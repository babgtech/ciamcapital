// LE MOTEUR. Observe, decide, pose, suit la file, et solde.
//
//   node --env-file=.env src/moteur.ts
//
// 🔴 IL DEMARRE DESARME. `arme` vit dans le fichier de reglages, ecrit par
// l API depuis la page. A blanc, tout est calcule, decide et publie, et rien
// n est poste. Voir `src/reglages.ts`.
//
// ═══ LE BUDGET DE TEMPS, MESURE ═══
//
//   trame WSS -> decision        : immediat (en memoire, pas de requete)
//   signature de l ordre         : 2,4 ms   (locale, mesuree)
//   aller-retour vers la place   : ~32 ms   (depuis le VPS ; 83 ms d ici)
//   ------------------------------------------------
//   trame -> ordre pose          : ~35 ms depuis le VPS
//
// Le retrait des cotations coute ~80 ms depuis le VPS. C est la defense.
//
// ═══ CE QUE LA MESURE DIT DE LA STRATEGIE, ET IL FAUT LE LIRE ═══
//
// 🔴 A `decalageTicks: 0` — rejoindre la file AU meilleur achat — on n est
//    JAMAIS servi. Mesure du 02/12/2026 (`src/simuler-file.ts`, 9 minutes,
//    4 marches, ~344 000 trames, 5 parts) : zero paire servie, zero jambe
//    seule. La profondeur devant nous (72 paires en mediane) ne se consomme
//    pas en 300 s.
//
// 🔴 ET LA MARGE EST LE BUDGET D AMELIORATION. Pour passer devant la file il
//    faut AMELIORER le meilleur achat, ce qui coute un cent PAR JAMBE. Or la
//    marge vaut `100 − achatYES − achatNO`. Ameliorer les deux jambes d un
//    tick consomme donc exactement 2 cents de marge. A 1 cent de marge — 75 %
//    du temps mesure — on peut soit rester au fond d une file qui ne bouge
//    pas, soit passer devant pour un gain NUL. On ne peut pas les deux.
//    La strategie n existe donc que dans les fenetres a marge LARGE
//    (>= 3 cents : 11 % du temps en phase finale).
//
// ⚠️ ET EN TETE DE FILE ON SUBIT LA SELECTION ADVERSE : on est servi quand un
//    taker informe vend dans notre cotation, c est-a-dire au moment ou on a
//    tort. Le simulateur ne peut pas le voir — il suppose que notre presence
//    ne change pas le comportement des autres. Son taux de remplissage en tete
//    de file est donc un MAJORANT, pas une prevision.

import { createServer, type ServerResponse } from 'node:http';
import { marchesAVenir, heureDeLaPlace, WSS, type Marche } from './place.ts';
import { Carnets, PlaceEnFile, margeCents, enPrix, type CarnetJeton } from './carnet.ts';
import { Passeur } from './ordres.ts';
import {
  lire as lireReglages,
  gainNetCompletionTaker,
  perteSortieTaker,
  partsPourMontant,
  gainAllerRetourMaker,
  coutCoupeAllerRetour,
  fraisTakerParPart,
  DEFAUTS,
  type Reglages,
} from './reglages.ts';

const PORT = Number(process.env.PORT_MOTEUR ?? 8093);
/**
 * 🔴 L INTERFACE D ECOUTE, et elle est piegeuse en conteneur.
 *
 * Defaut `127.0.0.1` : sur un poste, le moteur n est joignable que de la
 * machine. Mais DANS UN CONTENEUR, `127.0.0.1` est la boucle locale du
 * CONTENEUR — l API, qui vit dans un autre conteneur, ne l atteindrait pas, et
 * `/v1/flux` rendrait `moteur_injoignable` sans qu on comprenne pourquoi.
 *
 * En compose on pose donc `HOTE_MOTEUR=0.0.0.0`. Ce n est PAS une ouverture
 * vers Internet : ce service ne publie AUCUN port (pas de `ports:`), il n est
 * donc joignable que depuis le reseau prive du projet compose.
 */
const HOTE = process.env.HOTE_MOTEUR ?? '127.0.0.1';
/** Periode de relecture des reglages. L armement depuis la page coute ca. */
const PERIODE_REGLAGES_MS = 1_000;
/** Cadence de la boucle de decision. 250 ms : largement sous le mouvement. */
const PERIODE_DECISION_MS = 250;
const JOURNAL_MAX = 300;

const L = (...a: unknown[]): void => console.log(new Date().toISOString(), '[moteur]', ...a);

// ═══════════════════════════════════════════════════════ le journal et le bus
//
// Un seul bus d evenements. La page le lit en SSE, et le journal garde les
// derniers pour qu une page qui arrive ne voie pas un ecran vide.

export type Evenement = {
  t: string;
  genre:
    | 'MARCHES' | 'OCCASION' | 'POSE' | 'FILE' | 'REMPLISSAGE' | 'COMPLET' | 'BOITEUX'
    | 'COMPLETION' | 'COUPE' | 'EXPIRE' | 'REGLAGES' | 'ARME' | 'ENNUI' | 'ETAT'
    // Aller-retour : l achat pose, la vente partie, la boucle fermee.
    | 'ACHAT' | 'VENTE' | 'BOUCLE';
  texte: string;
  donnees?: Record<string, unknown>;
};

const journal: Evenement[] = [];
const abonnes = new Set<ServerResponse>();

function emettre(genre: Evenement['genre'], texte: string, donnees?: Record<string, unknown>): void {
  const e: Evenement = donnees === undefined
    ? { t: new Date().toISOString(), genre, texte }
    : { t: new Date().toISOString(), genre, texte, donnees };
  journal.push(e);
  if (journal.length > JOURNAL_MAX) journal.shift();
  const trame = `event: ${genre}\ndata: ${JSON.stringify(e)}\n\n`;
  for (const res of abonnes) {
    // 🔴 Un abonne mort ne doit pas tuer le moteur. `write` leve sur une
    // socket fermee ; on le retire au lieu de laisser l exception monter.
    try {
      res.write(trame);
    } catch {
      abonnes.delete(res);
    }
  }
  if (genre !== 'FILE' && genre !== 'ETAT') L(`${genre} ${texte}`);
}

// ═══════════════════════════════════════════════════════════════ les cycles

type EtatCycle = 'EN_FILE' | 'BOITEUX' | 'COMPLET' | 'SOLDE' | 'EXPIRE' | 'REFUSE';

type Cycle = {
  slug: string;
  fin: number;
  ouvertA: number;
  parts: number;
  centsYes: number;
  centsNo: number;
  margeViseeCents: number;
  yes: PlaceEnFile;
  no: PlaceEnFile;
  jetonYes: string;
  jetonNo: string;
  etat: EtatCycle;
  aBlanc: boolean;
  /** Remplissage CONFIRME par le canal `user`, en parts. */
  servieYes: number;
  servieNo: number;
};

const cycles = new Map<string, Cycle>();
/** Cycles termines, pour le bilan. Borne : on n en garde que les 200 derniers. */
const termines: { slug: string; etat: EtatCycle; margeCents: number; parts: number; gain: number }[] = [];

/** Le bilan du jour, en trois seaux qui ne se melangent pas. */
const bilan = {
  jour: new Date().toISOString().slice(0, 10),
  /** Ensembles complets : gain VERROUILLE (1,00 − cout), encaisse a la resolution. */
  acquisUsdc: 0,
  ensemblesComplets: 0,
  /** Jambes soldees : perte ou gain REALISE en cash. */
  realiseUsdc: 0,
  jambesSoldees: 0,
  /**
   * 🔴 UN SEAU A PART, et il ne se melange a rien. Une jambe seule echue est
   * PORTEE jusqu a la resolution faute de `side: SELL` — la perte est donc une
   * ESTIMATION de ce qu une vente aurait coute, pas une perte encaissee. La
   * confondre avec `realiseUsdc` rendrait le net du jour faux.
   */
  perteEstimeePorteeUsdc: 0,
  jambesPortees: 0,
  /** Aller-retours boucles : achete puis revendu, frais nuls des deux cotes. */
  allerRetoursBoucles: 0,
  /** Positions soldees EN CROISANT faute de vente maker. Le cout du risque. */
  coupes: 0,
  /** Frais takers reellement preleves, lus dans `feeRateBps` du canal `user`. */
  fraisUsdc: 0,
  completions: 0,
  /** Parts engagees a cet instant, toutes jambes confondues. */
  partsEnVol: 0,
};
const bilanNet = (): number => bilan.acquisUsdc + bilan.realiseUsdc - bilan.fraisUsdc;

// ═══════════════════════════════════════════════════════════════ LA CAISSE
//
// 🔴 POURQUOI ELLE EXISTE. Tout le `bilan` ci-dessus est calcule sur nos prix
// VISES : `margeViseeCents`, `gainAllerRetourMaker(spread)`, `perteSortieTaker`.
// C est un MODELE de ce qu on croit avoir fait. Si un remplissage arrive a un
// autre prix, partiellement, ou pas du tout, le bilan continue d afficher
// l INTENTION. Question de Raoul le 02/12/2026 : « est-ce qu il garde ma
// rentabilite en tete ? » — reponse honnete a ce moment-la : il connaissait le
// spread VISE, pas ce qu il avait encaisse.
//
// La caisse ne compte que des FAITS : chaque part reellement remplie, au prix
// auquel elle l a ete, tel que la place nous le dit. Elle ne peut pas se
// tromper sur la rentabilite, parce qu elle n a aucune opinion.
//
// 🔴 ET ELLE SE NOURRIT DES EVENEMENTS `order`, PAS `trade`. Le payload d un
// `trade` porte `side` ET `traderSide`, et rien ne dit laquelle des deux est
// NOTRE cote — or le SIGNE de l argent en depend entierement. Un `order`, lui,
// est NOTRE ordre : son `side` est le notre, sans ambiguite. On ne devine pas
// le sens d un flux d argent.
const caisse = {
  /** Ce qui est SORTI pour acheter des parts. */
  achatsUsdc: 0,
  /** Ce qui est RENTRE en les revendant. */
  ventesUsdc: 0,
  /** Frais reellement preleves, lus dans `feeRateBps` des echanges. */
  fraisUsdc: 0,
  partsAchetees: 0,
  partsVendues: 0,
};
/**
 * orderId -> parts DEJA comptees. Le canal `user` renvoie `sizeMatched`
 * CUMULE a chaque mise a jour : sans ce garde, un ordre rempli en trois fois
 * compterait trois fois son volume.
 */
const remplisComptes = new Map<string, number>();

/** Parts detenues et pas encore revendues, d apres les faits. */
const inventaire = (): number => caisse.partsAchetees - caisse.partsVendues;
/**
 * Le resultat ENCAISSE : ce qui est rentre moins ce qui est sorti, frais
 * compris. ⚠️ Il est NEGATIF tant qu on detient du stock — normal, on a paye
 * des parts qu on n a pas encore revendues. C est pour ca que
 * `valeurInventaire()` est publiee A COTE, et jamais additionnee en silence.
 */
const caisseNette = (): number => caisse.ventesUsdc - caisse.achatsUsdc - caisse.fraisUsdc;

/**
 * Le stock detenu, valorise au meilleur ACHAT du moment : ce qu on en tirerait
 * en le soldant maintenant, avant frais. `null` si aucun carnet n est
 * exploitable — on ne valorise pas a l aveugle.
 */
function valeurInventaire(): number | null {
  const n = inventaire();
  if (n <= 0) return 0;
  for (const x of tours.values()) {
    const bid = carnets.connu(x.jeton)?.meilleurAchat() ?? null;
    if (bid !== null) return enPrix(bid) * n;
  }
  return null;
}

function verifierJour(): void {
  const j = new Date().toISOString().slice(0, 10);
  if (j === bilan.jour) return;
  // Le coupe-circuit est quotidien : un nouveau jour remet les compteurs, mais
  // on le DIT, sinon un desarmement de la veille semblerait sans cause.
  emettre('ETAT', `nouveau jour : bilan remis a zero (la veille : ${bilanNet().toFixed(2)} USDC)`);
  Object.assign(bilan, {
    jour: j, acquisUsdc: 0, ensemblesComplets: 0, realiseUsdc: 0, jambesSoldees: 0,
    perteEstimeePorteeUsdc: 0, jambesPortees: 0, allerRetoursBoucles: 0, coupes: 0,
    fraisUsdc: 0, completions: 0,
  });
}

// ═══════════════════════════════════════════════════════════════ l etat vivant

const carnets = new Carnets();
let reglages: Reglages = DEFAUTS;
let sourceReglages: 'fichier' | 'defaut' = 'defaut';
let ennuiReglages: string | null = null;
let passeur: Passeur | null = null;
let marchesSuivis: Marche[] = [];
let ws: WebSocket | null = null;
let trames = 0;
let derniereTrame = 0;
let reconnexions = 0;
let decalagePlace = 0;
/** 🔴 Pose par le coupe-circuit. Seul un redemarrage ou un nouveau jour le leve. */
let coupeCircuit: string | null = null;
/** Jetons dont les metadonnees de marche sont deja en cache dans le SDK. */
const chauffes = new Set<string>();

const maintenantPlace = (): number => Math.floor((Date.now() + decalagePlace) / 1000);
/** Vrai si on peut engager de l argent MAINTENANT. */
const peutAgir = (): boolean => reglages.arme && coupeCircuit === null && sourceReglages === 'fichier';

// ═══════════════════════════════════════════════════════════════ les reglages

async function relireReglages(): Promise<void> {
  const r = await lireReglages();
  const avant = JSON.stringify(reglages);
  const armeAvant = reglages.arme;
  reglages = r.reglages;
  sourceReglages = r.source;
  ennuiReglages = r.ennui;
  if (r.ennui) emettre('ENNUI', `reglages : ${r.ennui}`);
  if (JSON.stringify(reglages) !== avant) {
    emettre('REGLAGES', `reglages relus (${r.source})`, { ...reglages, source: r.source });
  }
  // 🔴 Desarmer doit RETIRER les cotations, pas seulement cesser d en poser.
  // Sans ca, « eteindre » laisse des ordres vivants au carnet.
  if (armeAvant && !reglages.arme) {
    emettre('ARME', 'DESARME — retrait de toutes les cotations');
    if (passeur) {
      const r2 = await passeur.toutRetirer();
      if (r2.ennui) emettre('ENNUI', `retrait total : ${r2.ennui}`);
      else emettre('ARME', `${r2.annules} ordre(s) retire(s)`);
    }
  }
  if (!armeAvant && reglages.arme) {
    emettre('ARME', `🔴 ARME — ${reglages.taillePartsParJambe} parts/jambe, seuil ${reglages.margeMiniCents}c, decalage ${reglages.decalageTicks} tick(s)`);
  }
}

// ═══════════════════════════════════════════════════ LE RECUL APRES UN ECHEC
//
// 🔴 CE QUI MANQUAIT, ET C ETAIT UNE TEMPETE DE REESSAIS.
//
// Un cycle n est enregistre (`cycles.set` / `tours.set`) qu en cas de SUCCES.
// Une pose qui echoue ne laisse donc AUCUNE trace, et la boucle de decision —
// qui tourne toutes les 250 ms — reessaie le meme marche QUATRE FOIS PAR
// SECONDE. A 2 marches et 2 ordres par tentative : 16 ordres par seconde, soit
// **960 par minute**. Le plafond dur du passeur (60/min) saturait en moins de
// quatre secondes, et tout le reste se lisait « plafond de cadence du passeur ».
//
// Signale par Raoul le 02/12/2026 : il voyait d abord `exception / exception`
// — tres probablement le rate limit de Polymarket lui-meme, atteint avant le
// notre — puis le plafond local. Le plafond a fait son travail : c est la seule
// raison pour laquelle ca n a pas ete 960 vrais ordres. Mais il n aurait JAMAIS
// du etre atteint.
//
// Le recul est EXPONENTIEL et PAR MARCHE : un marche qui refuse nos ordres
// refusera probablement le suivant, et insister ne fait que nous faire
// etrangler par la place.
const pauses = new Map<string, { jusqua: number; suite: number }>();
/** Plafond du recul : au-dela, insister n apprend plus rien. */
const RECUL_MAX_MS = 60_000;

function enPause(slug: string): boolean {
  const p = pauses.get(slug);
  return p !== undefined && Date.now() < p.jusqua;
}

function marquerEchec(slug: string, pourquoi: string): void {
  const p = pauses.get(slug) ?? { jusqua: 0, suite: 0 };
  p.suite += 1;
  const attente = Math.min(RECUL_MAX_MS, 1_000 * 2 ** (p.suite - 1));
  p.jusqua = Date.now() + attente;
  pauses.set(slug, p);
  emettre('ENNUI', `recul sur ${slug.replace('btc-updown-5m-', '')} : ${Math.round(attente / 1000)} s avant un nouvel essai (${p.suite}e echec d affilee) — ${pourquoi}`, {
    slug,
    attenteMs: attente,
    echecsDAffilee: p.suite,
    pourquoi,
  });
  // La table ne doit pas grossir : les marches tournent toutes les 300 s.
  if (pauses.size > 200) {
    for (const [s2, v] of pauses) if (Date.now() > v.jusqua + RECUL_MAX_MS) pauses.delete(s2);
  }
}

/** Un succes efface le recul : le marche a de nouveau droit aux 250 ms. */
function marquerSucces(slug: string): void {
  pauses.delete(slug);
}

// ═══════════════════════════════════════════════════════════════ la decision

/**
 * Cherche une occasion sur un marche, et la prend si elle tient.
 *
 * L ordre des portes compte : les moins cheres d abord, pour que la boucle a
 * 250 ms ne fasse rien 99 % du temps.
 */
async function tenterOuvrir(m: Marche): Promise<void> {
  if (cycles.has(m.slug)) return;
  // 🔴 Le recul AVANT tout le reste : c est lui qui empeche la tempete.
  if (enPause(m.slug)) return;
  const yes = carnets.connu(m.jetons[0]);
  const no = carnets.connu(m.jetons[1]);
  if (!yes || !no) return;

  const t = maintenantPlace();
  if (m.fin - t < reglages.echeanceSortieS) return;

  // Porte de fraicheur ET de marge : `margeCents` rend null si un carnet n est
  // pas ancre ou date de plus de 1,5 s.
  const marge = margeCents(yes, no);
  if (marge === null) return;

  const aYes = yes.meilleurAchat();
  const aNo = no.meilleurAchat();
  if (aYes === null || aNo === null) return;

  // Le decalage, un tick par jambe. Negatif = on AMELIORE et on passe devant
  // la file, en payant 2 cents de marge. Voir l en-tete.
  const centsYes = aYes - reglages.decalageTicks;
  const centsNo = aNo - reglages.decalageTicks;
  if (centsYes < 1 || centsNo < 1 || centsYes > 99 || centsNo > 99) return;

  // 🔴 Ne JAMAIS croiser. Un achat au prix de la meilleure vente nous rendrait
  // taker, et la marge taker est negative. `postOnly` le refuserait cote place,
  // mais on ne depense pas un aller-retour pour se faire dire non.
  const vYes = yes.meilleureVente();
  const vNo = no.meilleureVente();
  if (vYes !== null && centsYes >= vYes) return;
  if (vNo !== null && centsNo >= vNo) return;

  // Le seuil porte sur la marge de NOS prix, pas sur celle du haut de carnet.
  const margeVisee = 100 - centsYes - centsNo;
  if (margeVisee < reglages.margeMiniCents) return;

  const parts = reglages.taillePartsParJambe;
  if (bilan.partsEnVol + parts * 2 > reglages.plafondPartsEnVol) return;

  emettre('OCCASION', `${m.slug.replace('btc-updown-5m-', '')} marge ${margeVisee}c a ${enPrix(centsYes)}/${enPrix(centsNo)} (haut de carnet ${marge}c)`, {
    slug: m.slug,
    margeVisee,
    margeHautDeCarnet: marge,
    devantYes: yes.tailleA(centsYes, true),
    devantNo: no.tailleA(centsNo, true),
  });

  // 🔴 La place en file est relevee AVANT la pose : une fois notre ordre
  // accepte, le niveau nous inclut, et on se compterait devant nous-memes.
  const suiviYes = new PlaceEnFile(yes, true, centsYes, parts);
  const suiviNo = new PlaceEnFile(no, true, centsNo, parts);

  const resultat = passeur
    ? await passeur.poserPaire({ jeton: m.jetons[0], cents: centsYes, parts }, { jeton: m.jetons[1], cents: centsNo, parts })
    : null;

  if (resultat && !resultat.completes) {
    suiviYes.fermer();
    suiviNo.fermer();
    // 🔴 LE MESSAGE, PAS SEULEMENT LE CODE. La premiere version ne publiait que
    // `refus`, donc « exception / exception » : un journal qui dit qu il y a un
    // probleme sans dire lequel. La cause existait, dans les logs du conteneur
    // uniquement. Signale par Raoul le 02/12/2026.
    const refus = resultat.poses.map((p) => p.refus ?? p.statut ?? '?').join(' / ');
    const causes = [...new Set(resultat.poses.map((p) => p.message).filter(Boolean))].join(' ; ');
    emettre('POSE', `REFUSEE sur ${m.slug.replace('btc-updown-5m-', '')} : ${refus}${causes ? ` — ${causes}` : ''}${resultat.rattrapage ? ` — ${resultat.rattrapage}` : ''}`, {
      slug: m.slug,
      refus,
      causes: causes || null,
      boiteuse: resultat.boiteuse,
      rattrapage: resultat.rattrapage,
      dureeMs: Math.round(resultat.dureeMs),
    });
    marquerEchec(m.slug, causes || refus);
    return;
  }

  const aBlanc = resultat?.aBlanc ?? true;
  marquerSucces(m.slug);
  cycles.set(m.slug, {
    slug: m.slug,
    fin: m.fin,
    ouvertA: Date.now(),
    parts,
    centsYes,
    centsNo,
    margeViseeCents: margeVisee,
    yes: suiviYes,
    no: suiviNo,
    jetonYes: m.jetons[0],
    jetonNo: m.jetons[1],
    etat: 'EN_FILE',
    aBlanc,
    servieYes: 0,
    servieNo: 0,
  });
  if (!aBlanc) bilan.partsEnVol += parts * 2;

  emettre('POSE', `${aBlanc ? 'A BLANC' : 'POSEE'} ${parts}×${enPrix(centsYes)} + ${parts}×${enPrix(centsNo)} sur ${m.slug.replace('btc-updown-5m-', '')} — marge ${margeVisee}c${resultat ? `, ${resultat.dureeMs.toFixed(0)} ms` : ''}`, {
    slug: m.slug,
    parts,
    prixYes: enPrix(centsYes),
    prixNo: enPrix(centsNo),
    margeVisee,
    aBlanc,
    dureeMs: resultat ? Math.round(resultat.dureeMs) : null,
    devantYes: suiviYes.devantAuDepart,
    devantNo: suiviNo.devantAuDepart,
  });
}

/**
 * La jambe seule : completer en PRENANT, ou couper. C est ici que vit tout le
 * risque de la strategie.
 */
async function traiterBoiteux(c: Cycle): Promise<void> {
  const detenueEstYes = c.servieYes > 0;
  const detenue = detenueEstYes ? c.yes : c.no;
  const manquanteJeton = detenueEstYes ? c.jetonNo : c.jetonYes;
  const detenueJeton = detenueEstYes ? c.jetonYes : c.jetonNo;
  const partsDetenues = detenueEstYes ? c.servieYes : c.servieNo;
  const prixPaye = enPrix(detenue.cents);

  const carnetManquant = carnets.connu(manquanteJeton);
  const carnetDetenu = carnets.connu(detenueJeton);
  const ask = carnetManquant?.meilleureVente() ?? null;
  const bid = carnetDetenu?.meilleurAchat() ?? null;

  const gain = ask !== null ? gainNetCompletionTaker(prixPaye, enPrix(ask)) : null;
  const perte = bid !== null ? perteSortieTaker(prixPaye, enPrix(bid)) : null;
  const seuil = reglages.margeCompletionCents / 100;
  const echue = c.fin - maintenantPlace() < reglages.echeanceSortieS;

  // 1. Completer en prenant, si ca paie encore APRES les frais takers.
  if (reglages.completerEnTaker && gain !== null && ask !== null && gain >= seuil) {
    // On retire d abord notre cotation de la jambe manquante : elle est
    // inutile et elle pourrait etre servie EN PLUS de la prise.
    if (passeur) await passeur.retirer(manquanteJeton);
    const pose = passeur ? await passeur.prendre(manquanteJeton, ask, partsDetenues) : null;
    if (!pose || pose.ok) {
      c.etat = 'COMPLET';
      bilan.ensemblesComplets += partsDetenues;
      bilan.acquisUsdc += gain * partsDetenues;
      bilan.completions += 1;
      emettre('COMPLETION', `PRISE de la jambe ${detenueEstYes ? 'NO' : 'YES'} a ${enPrix(ask)} — gain net ${(gain * 100).toFixed(2)}c/part sur ${partsDetenues} parts`, {
        slug: c.slug,
        prixPris: enPrix(ask),
        gainNetCents: Number((gain * 100).toFixed(2)),
        parts: partsDetenues,
      });
      clore(c);
      return;
    }
    emettre('ENNUI', `prise refusee (${pose.refus ?? '?'}) — on retombe sur la coupe`);
  }

  // 2. Couper, si l echeance est la. Avant l echeance, on laisse la jambe
  //    maker tenter d etre servie : couper coute les frais takers tout de
  //    suite, attendre ne coute rien tant que le marche ne bouge pas.
  if (!echue) return;

  // 🔴 ON VEND POUR DE VRAI DEPUIS LE 02/12/2026.
  //
  // Avant, ce chemin appelait `prendre(detenueJeton, bid, 0)` — un ACHAT de
  // ZERO part sur la jambe qu on detient, qui ne vend rien — puis inscrivait
  // la perte en REALISE. Le bilan affichait donc une perte encaissee pour une
  // vente qui n avait jamais eu lieu. Puis, le temps que `vendre()` existe, la
  // jambe etait declaree PORTEE jusqu a la resolution : honnete, mais c est la
  // perte MAXIMALE. Maintenant `passeur.vendre(..., maker: false)` croise vers
  // le bas et sort la position.
  //
  // On retire d abord la cotation d achat devenue inutile : la laisser, c est
  // risquer d etre servi sur la jambe manquante APRES avoir solde l autre.
  if (passeur) await passeur.retirer(manquanteJeton);

  if (bid === null || perte === null) {
    // Carnet illisible : on ne vend pas a l aveugle. La position est portee, et
    // c est dit comme tel — dans un seau qui ne se melange pas au realise.
    c.etat = 'EXPIRE';
    bilan.jambesPortees += partsDetenues;
    emettre('COUPE', `🔴 ${partsDetenues} parts a solder sur ${c.slug.replace('btc-updown-5m-', '')} mais le carnet est illisible — position PORTEE jusqu a la resolution`, {
      slug: c.slug,
      parts: partsDetenues,
      portee: true,
    });
    clore(c);
    return;
  }

  const vente = passeur ? await passeur.vendre(detenueJeton, bid, partsDetenues, false) : null;
  if (vente && !vente.ok) {
    // Une vente refusee ne doit PAS etre comptee comme realisee.
    c.etat = 'EXPIRE';
    bilan.jambesPortees += partsDetenues;
    bilan.perteEstimeePorteeUsdc += perte * partsDetenues;
    emettre('COUPE', `🔴 vente REFUSEE (${vente.refus ?? '?'}) sur ${partsDetenues} parts — position PORTEE. ${vente.message ?? ''}`, {
      slug: c.slug,
      parts: partsDetenues,
      refus: vente.refus,
      portee: true,
    });
    clore(c);
    return;
  }

  c.etat = 'SOLDE';
  bilan.jambesSoldees += partsDetenues;
  bilan.realiseUsdc -= perte * partsDetenues;
  bilan.fraisUsdc += fraisTakerParPart(enPrix(bid)) * partsDetenues;
  bilan.coupes += 1;
  emettre('COUPE', `🔴 jambe ${detenueEstYes ? 'YES' : 'NO'} seule SOLDEE a ${enPrix(bid)} sur ${c.slug.replace('btc-updown-5m-', '')} — ${(perte * 100).toFixed(2)}c/part de perte sur ${partsDetenues} parts, frais takers compris`, {
    slug: c.slug,
    parts: partsDetenues,
    prixSortie: enPrix(bid),
    perteCents: Number((perte * 100).toFixed(2)),
    aBlanc: vente?.statut === 'a_blanc',
  });
  clore(c);
}

function clore(c: Cycle): void {
  c.yes.fermer();
  c.no.fermer();
  cycles.delete(c.slug);
  if (!c.aBlanc) bilan.partsEnVol = Math.max(0, bilan.partsEnVol - c.parts * 2);
  termines.push({ slug: c.slug, etat: c.etat, margeCents: c.margeViseeCents, parts: c.parts, gain: 0 });
  if (termines.length > 200) termines.shift();

  // Coupe-circuit : la perte du jour depasse le plafond.
  if (bilanNet() < -reglages.plafondPerteJourUsdc && coupeCircuit === null) {
    coupeCircuit = `perte du jour ${bilanNet().toFixed(2)} USDC au-dela du plafond de ${reglages.plafondPerteJourUsdc}`;
    emettre('ARME', `🔴🔴 COUPE-CIRCUIT : ${coupeCircuit}. Plus aucun ordre jusqu au redemarrage.`);
    if (passeur) void passeur.toutRetirer();
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// L ALLER-RETOUR : acheter en maker, revendre `spreadCible` plus haut.
//
// 🔴 CE MODE N A AUCUNE GARANTIE DE PROFIT, et c est la difference de fond
//    avec les ensembles complets. Un ensemble paie 1,00 $ a la resolution quoi
//    qu il arrive ; ici, si l achat est servi et que la vente ne l est pas, on
//    est LONG dans un marche qui bouge de 26,5 cents la minute — soit 0,44
//    cent par seconde. La seule chose qui borne la perte est `delaiCoupeMs`.
//
// 🟢 CE QUI REND LA SORTIE RAPIDE : la vente est PRE-SIGNEE a l instant ou
//    l achat est pose, pas apres son remplissage. Quand le remplissage arrive,
//    il ne reste que l envoi — ~32 ms depuis le VPS. On retire ainsi du chemin
//    critique les 2,4 ms de signature, et surtout le RISQUE qu une signature a
//    froid (164 ms sur un marche neuf) tombe au pire moment.
//
// ⚠️ « Moins d une milliseconde » n est pas atteignable, et aucun code ne le
//    rendra possible : le plancher est l aller-retour reseau vers la place,
//    mesure a 32 ms depuis le VPS. Ce qui est atteignable, c est de REAGIR en
//    ~32 ms et de MESURER chaque saut — ce que fait `latence` ci-dessous.

type EtatTour = 'ACHAT_POSE' | 'ACHETE' | 'VENTE_POSEE' | 'BOUCLE' | 'COUPE' | 'EXPIRE';

type Tour = {
  slug: string;
  fin: number;
  jeton: string;
  cote: 'YES' | 'NO';
  parts: number;
  centsAchat: number;
  centsVente: number;
  etat: EtatTour;
  aBlanc: boolean;
  /** Parts achetees confirmees par le canal `user`. */
  achetees: number;
  /** Parts dont la vente est DEJA partie : evite de vendre deux fois. */
  couvertes: number;
  /** Parts revendues confirmees. */
  vendues: number;
  venteSignee: unknown | null;
  fileAchat: PlaceEnFile;
  /** Les horodatages. C est d eux que sort la latence affichee. */
  tDecision: number;
  tAchatPose: number | null;
  tRemplissage: number | null;
  tVentePosee: number | null;
  tFin: number | null;
  latence: { achatMs: number | null; signatureVenteMs: number | null; venteMs: number | null };
  /** Combien de fois cet ordre a ete annule puis repose au contact. */
  requotes: number;
  tDernierRequote: number;
};

const tours = new Map<string, Tour>();

/** Choisit la jambe la plus ACCUEILLANTE : celle dont l ecart est le plus large. */
function meilleureJambe(m: Marche): { jeton: string; cote: 'YES' | 'NO'; carnet: CarnetJeton; achat: number; vente: number; ecart: number } | null {
  const candidats: { jeton: string; cote: 'YES' | 'NO'; carnet: CarnetJeton; achat: number; vente: number; ecart: number }[] = [];
  for (const [i, jeton] of m.jetons.entries()) {
    const c = carnets.connu(jeton);
    if (!c || !c.exploitable()) continue;
    const a = c.meilleurAchat();
    const v = c.meilleureVente();
    if (a === null || v === null) continue;
    candidats.push({ jeton, cote: i === 0 ? 'YES' : 'NO', carnet: c, achat: a, vente: v, ecart: v - a });
  }
  candidats.sort((x, y) => y.ecart - x.ecart);
  return candidats[0] ?? null;
}

async function tenterTour(m: Marche): Promise<void> {
  if (tours.has(m.slug)) return;
  if (enPause(m.slug)) return;
  const t = maintenantPlace();
  if (m.fin - t < reglages.echeanceSortieS) return;

  const j = meilleureJambe(m);
  if (!j) return;

  // ════════════════════════════════════════════════════════════════════════
  // 🔴 LA CONDITION QUI DECIDE DE TOUT, ET CE N EST PAS LA LATENCE.
  //
  // `decalageTicks` s applique AUSSI ici, et c est tout ce qui separe un bot
  // qui ne sera JAMAIS servi d un bot qui peut l etre.
  //
  //   decalage 0  -> on achete AU meilleur achat : on rejoint la file DERRIERE
  //                  toute la profondeur. Mesure du 02/12/2026 sur un marche
  //                  reel : 634 et 906 parts devant nos 19. Aucune vitesse
  //                  d execution ne fait remonter dans une file prix-puis-temps
  //                  — seul le PRIX le fait. A 0 ms on serait toujours 634
  //                  parts derriere.
  //   decalage -1 -> on AMELIORE d un cent : on devient le meilleur achat, donc
  //                  PREMIER de la file, plus personne devant. Ca coute un cent
  //                  pris sur le spread.
  //
  // Et les deux prix doivent tenir DANS l ecart du carnet :
  //   - l achat ne doit pas croiser la meilleure vente (sinon on est taker, et
  //     `postOnly` le refuserait de toute facon) ;
  //   - la vente ne doit pas se poser AU-DESSUS de la meilleure vente, la ou
  //     personne ne vient jamais — l achat resterait nu jusqu a la coupe.
  //
  // Il faut donc de la place pour `spread` ET pour l amelioration. Sur un
  // carnet a 1 cent d ecart (le cas courant : 0,51 / 0,52) il n y a de place NI
  // pour ameliorer, NI pour un spread de 2 : les deux files se prennent par
  // l arriere, ou pas du tout.
  const centsAchat = j.achat - reglages.decalageTicks;
  const centsVente = centsAchat + reglages.spreadCibleCents;
  if (centsAchat < 1 || centsVente > 99) return;
  if (centsAchat >= j.vente) return;
  if (centsVente > j.vente) return;

  // Combien de parts sont devant nous a NOTRE prix. 0 = on est en tete de file,
  // et c est la seule situation ou la vitesse se met a compter.
  const devantNous = j.carnet.tailleA(centsAchat, true);

  // La taille : le montant en dollars l emporte quand il est pose.
  let parts: number;
  if (reglages.montantUsdc > 0) {
    const p = partsPourMontant(reglages.montantUsdc, enPrix(centsAchat));
    if (p === null) {
      // 🔴 On REFUSE, et on dit pourquoi. Poser « au plus proche » depenserait
      // plus que le montant demande, ou moins que le minimum de la place.
      emettre('ENNUI', `montant ${reglages.montantUsdc} $ insuffisant a ${enPrix(centsAchat)} : il faut au moins ${(5 * enPrix(centsAchat)).toFixed(2)} $ pour les 5 parts minimales`, {
        montantUsdc: reglages.montantUsdc,
        prix: enPrix(centsAchat),
        montantMini: Number((5 * enPrix(centsAchat)).toFixed(2)),
      });
      return;
    }
    parts = p;
  } else {
    parts = reglages.taillePartsParJambe;
  }
  if (bilan.partsEnVol + parts > reglages.plafondPartsEnVol) return;

  const tDecision = Date.now();
  emettre('OCCASION', `${m.slug.replace('btc-updown-5m-', '')} ${j.cote} ecart ${j.ecart}c : acheter ${parts}@${enPrix(centsAchat)} puis revendre @${enPrix(centsVente)} (+${reglages.spreadCibleCents}c) — ${devantNous === 0 ? 'EN TETE DE FILE' : `${devantNous} parts devant nous`}`, {
    slug: m.slug,
    cote: j.cote,
    ecartCents: j.ecart,
    parts,
    prixAchat: enPrix(centsAchat),
    prixVente: enPrix(centsVente),
    spreadCents: reglages.spreadCibleCents,
    gainSiBoucle: Number((gainAllerRetourMaker(reglages.spreadCibleCents) * parts).toFixed(4)),
    devantNous,
    enTeteDeFile: devantNous === 0,
    decalageTicks: reglages.decalageTicks,
  });

  // 🔴 Releve AVANT la pose : une fois notre ordre accepte, le niveau nous
  // inclut, et on se compterait devant nous-memes.
  const fileAchat = new PlaceEnFile(j.carnet, true, centsAchat, parts);

  // L achat, seul (pas une paire) : on passe par `posterSigne` pour mesurer
  // exactement le meme chemin que la vente, et pouvoir comparer les deux.
  let achatMs: number | null = null;
  let ok = true;
  let aBlanc = true;
  if (passeur) {
    const signe = await passeur.preSigner(j.jeton, centsAchat, parts, false);
    if (signe.ordre === null) {
      fileAchat.fermer();
      emettre('ENNUI', `signature de l achat en echec : ${signe.ennui}`, { slug: m.slug });
      marquerEchec(m.slug, `signature : ${signe.ennui}`);
      return;
    }
    const r = await passeur.posterSigne(signe.ordre, { jeton: j.jeton, cents: centsAchat, parts }, 'ACHAT maker');
    achatMs = r.dureeMs;
    ok = r.ok;
    aBlanc = r.statut === 'a_blanc';
    if (!ok) {
      fileAchat.fermer();
      emettre('ACHAT', `REFUSE : ${r.refus ?? r.statut ?? '?'}${r.message ? ` — ${r.message}` : ''}`, { slug: m.slug, refus: r.refus, message: r.message });
      marquerEchec(m.slug, r.message ?? r.refus ?? 'refus sans cause');
      return;
    }
  }

  const leTour: Tour = {
    slug: m.slug,
    fin: m.fin,
    jeton: j.jeton,
    cote: j.cote,
    parts,
    centsAchat,
    centsVente,
    etat: 'ACHAT_POSE',
    aBlanc,
    achetees: 0,
    couvertes: 0,
    vendues: 0,
    venteSignee: null,
    fileAchat,
    tDecision,
    tAchatPose: Date.now(),
    tRemplissage: null,
    tVentePosee: null,
    tFin: null,
    latence: { achatMs, signatureVenteMs: null, venteMs: null },
    requotes: 0,
    tDernierRequote: Date.now(),
  };
  marquerSucces(m.slug);
  tours.set(m.slug, leTour);
  if (!aBlanc) bilan.partsEnVol += parts;

  emettre('ACHAT', `${aBlanc ? 'A BLANC' : 'POSE'} ${parts}@${enPrix(centsAchat)} sur ${m.slug.replace('btc-updown-5m-', '')} ${j.cote}${achatMs === null ? '' : ` en ${achatMs.toFixed(0)} ms`} — devant nous ${fileAchat.devantAuDepart} parts`, {
    slug: m.slug,
    parts,
    prix: enPrix(centsAchat),
    achatMs: achatMs === null ? null : Math.round(achatMs),
    devant: fileAchat.devantAuDepart,
  });

  // 🟢 LA VENTE EST PRE-SIGNEE MAINTENANT, pas au remplissage. C est tout ce
  // qui nous separe de la vitesse maximale possible.
  if (passeur) {
    const s = await passeur.preSigner(j.jeton, centsVente, parts, true);
    leTour.latence.signatureVenteMs = s.dureeMs;
    if (s.ordre === null) {
      emettre('ENNUI', `pre-signature de la vente en echec : ${s.ennui} — la sortie devra etre signee au remplissage`, { slug: m.slug });
    } else {
      leTour.venteSignee = s.ordre;
      emettre('VENTE', `pre-signee @${enPrix(centsVente)} en ${s.dureeMs.toFixed(1)} ms — elle part a l instant du remplissage`, {
        slug: m.slug,
        prix: enPrix(centsVente),
        signatureMs: Number(s.dureeMs.toFixed(1)),
      });
    }
  }
}

/**
 * L achat vient d etre servi : on envoie la vente IMMEDIATEMENT.
 * Appelee depuis le canal `user`, pas depuis la boucle de 250 ms — attendre le
 * prochain tour ajouterait jusqu a 250 ms a la seule etape qui compte.
 */
async function surRemplissageAchat(t: Tour, servies: number): Promise<void> {
  t.achetees = servies;
  if (t.tRemplissage === null) t.tRemplissage = Date.now();
  const aCouvrir = servies - t.couvertes;
  if (aCouvrir <= 0) return;
  t.etat = 'ACHETE';
  if (!passeur) return;

  // 🔴 On ne vend QUE ce qu on detient. L ordre pre-signe porte la taille
  // ENTIERE : sur un remplissage PARTIEL il serait refuse par la place (on ne
  // vend pas a decouvert). On re-signe alors pour la quantite reelle, ce qui
  // coute 2,4 ms — le prix a payer pour couvrir l exposition tout de suite au
  // lieu d attendre le reste du remplissage.
  const partiel = aCouvrir < t.parts;
  let resultat;
  if (!partiel && t.venteSignee) {
    resultat = await passeur.posterSigne(t.venteSignee as never, { jeton: t.jeton, cents: t.centsVente, parts: aCouvrir }, 'VENTE maker (pre-signee)');
    t.venteSignee = null;
  } else {
    const s = await passeur.preSigner(t.jeton, t.centsVente, aCouvrir, true);
    if (s.ordre === null) {
      emettre('ENNUI', `vente partielle impossible a signer : ${s.ennui}`, { slug: t.slug });
      return;
    }
    resultat = await passeur.posterSigne(s.ordre, { jeton: t.jeton, cents: t.centsVente, parts: aCouvrir }, `VENTE maker (${aCouvrir}/${t.parts}, re-signee)`);
  }

  t.tVentePosee = Date.now();
  t.latence.venteMs = resultat.dureeMs;
  if (resultat.ok) {
    t.couvertes += aCouvrir;
    t.etat = 'VENTE_POSEE';
  }

  // 🔴 LE CHIFFRE QU IL FAUT VOIR : du remplissage de l achat a la vente
  // acceptee par la place.
  const reaction = t.tRemplissage === null ? null : t.tVentePosee - t.tRemplissage;
  emettre('VENTE', `${resultat.ok ? 'PARTIE' : 'REFUSEE'} ${aCouvrir}@${enPrix(t.centsVente)}${partiel ? ' (remplissage partiel, re-signee)' : ' (pre-signee)'} — reaction ${reaction === null ? '?' : reaction} ms, envoi ${resultat.dureeMs.toFixed(0)} ms`, {
    slug: t.slug,
    parts: aCouvrir,
    prix: enPrix(t.centsVente),
    reactionMs: reaction,
    envoiMs: Math.round(resultat.dureeMs),
    preSignee: !partiel,
    refus: resultat.refus,
  });
}

/** Fait avancer les allers-retours : boucle fermee, coupe, echeance. */
/**
 * 🔴 LE RE-COTAGE. La piece qui manquait, et la mesure le disait :
 * « file parcourue 0 % » sur 5 marches complets — pas UN echange a notre prix.
 *
 * Un ordre pose une fois est LAISSE SUR PLACE. Le sous-jacent bouge de
 * 26,5 cents la minute : en quelques secondes notre prix n est plus le contact,
 * et plus rien ne se traite dessus. Ce n est pas qu on perd la file — c est
 * qu on sort du marche.
 *
 * On ne re-cote QUE si rien n a ete servi. Des qu une part est achetee, la
 * question n est plus d entrer mais de sortir, et deplacer l achat n y change
 * rien.
 *
 * ⚠️ Re-coter COUTE la place dans la file : on repart au fond du niveau neuf.
 * C est acceptable ici precisement parce qu on etait de toute facon loin d etre
 * servi (600 a 900 parts de profondeur mesurees).
 */
async function recoterSiBesoin(x: Tour, force = false): Promise<boolean> {
  // 🔴 `force` sert la RECONCILIATION : un ordre DISPARU doit etre repose quel
  // que soit le reglage de re-cotage. Sans ca, `requoterSiDeriveTicks: 0`
  // laisserait le bot sans aucune cotation jusqu a ce que le marche bouge d un
  // cent — ce qui peut ne jamais arriver. Le probleme n est pas le prix la,
  // c est qu il n y a plus d ordre.
  if (!force && reglages.requoterSiDeriveTicks <= 0) return false;
  if (x.achetees > 0) return false;
  if (!force && Date.now() - x.tDernierRequote < reglages.requoterMiniMs) return false;

  const carnet = carnets.connu(x.jeton);
  if (!carnet || !carnet.exploitable()) return false;
  const bid = carnet.meilleurAchat();
  const ask = carnet.meilleureVente();
  if (bid === null || ask === null) return false;

  const cible = bid - reglages.decalageTicks;
  const derive = Math.abs(cible - x.centsAchat);
  if (!force && derive < reglages.requoterSiDeriveTicks) return false;

  // Le prix neuf doit tenir dans l ecart, exactement comme a l ouverture :
  // sinon on remplacerait un ordre hors marche par un autre ordre hors marche.
  const venteCible = cible + reglages.spreadCibleCents;
  if (cible < 1 || venteCible > 99 || cible >= ask || venteCible > ask) return false;

  const avant = x.centsAchat;
  if (passeur) {
    const r = await passeur.retirer(x.jeton);
    if (r.ennui) {
      emettre('ENNUI', `re-cotage impossible, l annulation a echoue : ${r.ennui}`, { slug: x.slug });
      return false;
    }
  }

  x.centsAchat = cible;
  x.centsVente = venteCible;
  x.requotes += 1;
  x.tDernierRequote = Date.now();
  // 🔴 La vente pre-signee portait l ANCIEN prix : elle est perimee. La garder
  // ferait sortir au mauvais niveau — c est le genre d erreur qui ne se voit
  // qu une fois l argent parti.
  x.venteSignee = null;
  // Et la place en file se remesure au niveau neuf.
  x.fileAchat.fermer();
  x.fileAchat = new PlaceEnFile(carnet, true, cible, x.parts);

  let poseMs: number | null = null;
  if (passeur) {
    const signe = await passeur.preSigner(x.jeton, cible, x.parts, false);
    if (signe.ordre === null) {
      emettre('ENNUI', `re-cotage : signature de l achat en echec (${signe.ennui})`, { slug: x.slug });
      return false;
    }
    const pose = await passeur.posterSigne(signe.ordre, { jeton: x.jeton, cents: cible, parts: x.parts }, 'ACHAT maker (re-cote)');
    poseMs = pose.dureeMs;
    x.latence.achatMs = pose.dureeMs;
    if (!pose.ok) {
      emettre('ACHAT', `re-cotage REFUSE : ${pose.refus ?? pose.statut ?? '?'}`, { slug: x.slug, refus: pose.refus });
      return false;
    }
    const sv = await passeur.preSigner(x.jeton, venteCible, x.parts, true);
    x.latence.signatureVenteMs = sv.dureeMs;
    if (sv.ordre !== null) x.venteSignee = sv.ordre;
  }

  emettre('ACHAT', `RE-COTE ${enPrix(avant)} -> ${enPrix(cible)} sur ${x.slug.replace('btc-updown-5m-', '')} ${x.cote} (derive ${derive} tick(s), ${x.requotes}e fois)${poseMs === null ? '' : ` en ${poseMs.toFixed(0)} ms`} — devant nous ${x.fileAchat.devantAuDepart} parts`, {
    slug: x.slug,
    de: enPrix(avant),
    vers: enPrix(cible),
    deriveTicks: derive,
    requotes: x.requotes,
    devantNous: x.fileAchat.devantAuDepart,
    poseMs: poseMs === null ? null : Math.round(poseMs),
  });
  return true;
}

/**
 * 🔴 LA RECONCILIATION. Le moteur doit VERIFIER que ses ordres existent encore,
 * pas le supposer.
 *
 * Defaut trouve le 02/12/2026, signale par Raoul (« quand ses ordres sont
 * oublies il ne requote pas ») : `ordresOuverts()` n etait appele QU UNE FOIS,
 * au demarrage. Si la place laissait tomber une de nos cotations — annulation
 * cote venue, fin de marche, perte de session — le moteur restait persuade
 * d etre en file et attendait son echeance. Sans erreur et sans trace : juste
 * un bot qui ne fait plus rien et qui a l air occupe.
 *
 * On compare donc notre croyance aux ordres que la PLACE declare.
 *
 * ⚠️ `listOpenOrders` est une lecture SIGNEE : on ne la fait pas a 250 ms. La
 * periode est volontairement lente — un ordre disparu ne devient pas plus
 * grave en 5 secondes, et marteler la place nous ferait plafonner.
 */
let derniereReconciliation = 0;
const PERIODE_RECONCILIATION_MS = Number(process.env.PERIODE_RECONCILIATION_MS ?? 5_000);
let reconciliations = 0;
let ordresDisparus = 0;
/** Ordres ouverts que le moteur ne reconnait pas. Voir la fin de `reconcilier`. */
let nbOrphelins = 0;
let dernierNbOrphelins = 0;

async function reconcilier(): Promise<void> {
  if (!passeur || !peutAgir()) return;
  if (Date.now() - derniereReconciliation < PERIODE_RECONCILIATION_MS) return;
  derniereReconciliation = Date.now();

  let ouverts;
  try {
    ouverts = await passeur.ordresOuverts();
  } catch (e) {
    emettre('ENNUI', `reconciliation impossible : ${e instanceof Error ? e.message : String(e)} — on ne sait plus si nos ordres vivent`);
    return;
  }
  reconciliations += 1;
  // Index par jeton+prix : c est ainsi que le moteur identifie ses cotations.
  const vus = new Set(ouverts.map((o) => `${o.jeton}@${o.cents}`));

  for (const x of tours.values()) {
    if (x.aBlanc) continue;

    // La cotation d ACHAT, attendue tant que rien n est servi.
    if (x.achetees === 0 && !vus.has(`${x.jeton}@${x.centsAchat}`)) {
      ordresDisparus += 1;
      emettre('ENNUI', `🔴 notre ACHAT ${x.parts}@${enPrix(x.centsAchat)} sur ${x.slug.replace('btc-updown-5m-', '')} a DISPARU du carnet de la place — on repose au contact`, {
        slug: x.slug,
        prix: enPrix(x.centsAchat),
        ordresOuvertsVus: ouverts.length,
      });
      // 🔴 `force: true` : on repose MEME si le prix n a pas derive et meme si
      // le re-cotage est desactive. Ici le probleme n est pas le prix, c est
      // l absence d ordre.
      await recoterSiBesoin(x, true);
      continue;
    }

    // La cotation de VENTE, attendue des qu on detient des parts non vendues.
    const detenues = x.achetees - x.vendues;
    if (detenues > 0 && x.couvertes > 0 && !vus.has(`${x.jeton}@${x.centsVente}`)) {
      ordresDisparus += 1;
      // 🔴 On ne repose PAS la vente a l aveugle. Si elle a disparu alors qu on
      // detient du stock, on ne sait pas POURQUOI — et re-poster pourrait
      // vendre deux fois les memes parts si elle avait en fait ete remplie
      // sans qu on l ait vu. La coupe dure s en charge : c est son role.
      emettre('ENNUI', `🔴 notre VENTE de ${detenues} parts @${enPrix(x.centsVente)} a DISPARU — ces parts sont NUES, la coupe dure les soldera`, {
        slug: x.slug,
        prix: enPrix(x.centsVente),
        parts: detenues,
      });
      x.couvertes = x.vendues;
    }
  }

  // 🔴 L INVERSE, ET C EST LE PLUS DANGEREUX : des ordres que la PLACE a, mais
  // que le moteur ne reconnait pas.
  //
  // D ou ils viennent : une exception a l envoi APRES acceptation (le moteur
  // croit avoir echoue), un redemarrage, un ordre pose a la main. Ce sont des
  // cotations VIVANTES sur un compte reel que personne ne surveille : si elles
  // sont servies, on se retrouve avec une position dont le moteur ne sait rien
  // et qu aucune coupe ne soldera.
  //
  // On ne les annule PAS d office : ce compte pourrait porter autre chose que
  // nos cycles. On les NOMME, fort, et la decision reste humaine.
  const attendus = new Set<string>();
  for (const x of tours.values()) {
    attendus.add(`${x.jeton}@${x.centsAchat}`);
    attendus.add(`${x.jeton}@${x.centsVente}`);
  }
  for (const c of cycles.values()) {
    attendus.add(`${c.jetonYes}@${c.centsYes}`);
    attendus.add(`${c.jetonNo}@${c.centsNo}`);
  }
  const orphelins = ouverts.filter((o) => !attendus.has(`${o.jeton}@${o.cents}`));
  nbOrphelins = orphelins.length;
  // On ne crie qu au CHANGEMENT, pas toutes les 5 secondes.
  if (orphelins.length > 0 && orphelins.length !== dernierNbOrphelins) {
    emettre('ENNUI', `🔴 ${orphelins.length} ordre(s) OUVERT(S) que le moteur ne reconnait pas : ${orphelins.slice(0, 4).map((o) => `${o.taille}@${enPrix(o.cents)} (servi ${o.servie})`).join(', ')}${orphelins.length > 4 ? '…' : ''}. Cotations vivantes que personne ne surveille — a annuler a la main si elles ne sont pas voulues.`, {
      nombre: orphelins.length,
      ordres: orphelins.slice(0, 10).map((o) => ({ id: o.id, prix: enPrix(o.cents), taille: o.taille, servie: o.servie, statut: o.statut })),
    });
  }
  dernierNbOrphelins = orphelins.length;
}

async function avancerTours(): Promise<void> {
  const t = maintenantPlace();
  await reconcilier();
  for (const x of [...tours.values()]) {
    // Le re-cotage d abord : il ne concerne que les ordres dont rien n a ete
    // servi, et il doit arriver AVANT qu on juge de l echeance.
    await recoterSiBesoin(x);
    // A blanc, on simule le remplissage par l estimation de file : c est tout
    // l interet du mode, voir le cycle se derouler sans engager un dollar.
    if (x.aBlanc) {
      const estime = x.fileAchat.servieEstimee;
      if (estime > x.achetees) await surRemplissageAchat(x, estime);
    }

    // Boucle fermee : tout ce qui a ete achete a ete revendu.
    if (x.vendues >= x.parts && x.parts > 0) {
      x.etat = 'BOUCLE';
      x.tFin = Date.now();
      const gain = gainAllerRetourMaker(x.centsVente - x.centsAchat) * x.vendues;
      bilan.allerRetoursBoucles += 1;
      bilan.realiseUsdc += gain;
      emettre('BOUCLE', `🟢 BOUCLE FERMEE sur ${x.slug.replace('btc-updown-5m-', '')} ${x.cote} : ${x.vendues} parts achetees ${enPrix(x.centsAchat)} revendues ${enPrix(x.centsVente)} = +${gain.toFixed(4)} USDC, frais NULS (maker des deux cotes)`, {
        slug: x.slug,
        parts: x.vendues,
        gainUsdc: Number(gain.toFixed(4)),
        cycleMs: x.tFin - x.tDecision,
        latence: x.latence,
      });
      cloreTour(x);
      continue;
    }

    const echue = x.fin - t < reglages.echeanceSortieS;
    const depuisRemplissage = x.tRemplissage === null ? null : Date.now() - x.tRemplissage;
    const tropLong = depuisRemplissage !== null && depuisRemplissage > reglages.delaiCoupeMs;

    // 🔴 LA COUPE. On detient des parts et la vente maker n est pas venue :
    // on SORT EN CROISANT, rentable ou pas. Le marche bouge de 0,44 cent par
    // seconde : attendre « encore un peu » est exactement ce qui transforme un
    // spread de 2 cents en perte de 20.
    const detenues = x.achetees - x.vendues;
    if (detenues > 0 && (tropLong || echue)) {
      const carnet = carnets.connu(x.jeton);
      const bid = carnet?.meilleurAchat() ?? null;
      if (passeur) await passeur.retirer(x.jeton);
      if (bid === null) {
        x.etat = 'EXPIRE';
        emettre('COUPE', `🔴 ${detenues} parts a couper sur ${x.slug.replace('btc-updown-5m-', '')} mais le carnet est illisible — position PORTEE`, { slug: x.slug, parts: detenues });
      } else {
        const cout = coutCoupeAllerRetour(enPrix(x.centsAchat), enPrix(bid));
        const r = passeur ? await passeur.vendre(x.jeton, bid, detenues, false) : null;
        x.etat = 'COUPE';
        if (!r || r.ok) {
          bilan.coupes += 1;
          bilan.realiseUsdc -= cout * detenues;
          bilan.fraisUsdc += fraisTakerParPart(enPrix(bid)) * detenues;
        }
        emettre('COUPE', `🔴 COUPE ${detenues} parts a ${enPrix(bid)} (achetees ${enPrix(x.centsAchat)}) apres ${depuisRemplissage ?? '?'} ms ${echue && !tropLong ? '[echeance]' : '[delai depasse]'} — ${(cout * 100).toFixed(2)}c/part frais takers compris`, {
          slug: x.slug,
          parts: detenues,
          prixSortie: enPrix(bid),
          coutCents: Number((cout * 100).toFixed(2)),
          raison: tropLong ? 'delai' : 'echeance',
          refus: r?.refus ?? null,
        });
      }
      x.tFin = Date.now();
      cloreTour(x);
      continue;
    }

    // Rien d achete et l echeance est la : on retire et on passe.
    if (detenues === 0 && echue) {
      if (passeur) await passeur.retirer(x.jeton);
      x.etat = 'EXPIRE';
      x.tFin = Date.now();
      emettre('EXPIRE', `${x.slug.replace('btc-updown-5m-', '')} ${x.cote} echu sans remplissage — file parcourue ${x.fileAchat.vue()['avancementPct'] ?? '?'} %`, {
        slug: x.slug,
        file: x.fileAchat.vue(),
      });
      cloreTour(x);
    }
  }
}

function cloreTour(x: Tour): void {
  x.fileAchat.fermer();
  tours.delete(x.slug);
  if (!x.aBlanc) bilan.partsEnVol = Math.max(0, bilan.partsEnVol - x.parts);
  toursTermines.push({
    slug: x.slug,
    cote: x.cote,
    etat: x.etat,
    parts: x.parts,
    achetees: x.achetees,
    vendues: x.vendues,
    spreadCents: x.centsVente - x.centsAchat,
    cycleMs: x.tFin === null ? null : x.tFin - x.tDecision,
    latence: x.latence,
  });
  if (toursTermines.length > 100) toursTermines.shift();

  if (bilanNet() < -reglages.plafondPerteJourUsdc && coupeCircuit === null) {
    coupeCircuit = `perte du jour ${bilanNet().toFixed(2)} USDC au-dela du plafond de ${reglages.plafondPerteJourUsdc}`;
    emettre('ARME', `🔴🔴 COUPE-CIRCUIT : ${coupeCircuit}. Plus aucun ordre jusqu au redemarrage.`);
    if (passeur) void passeur.toutRetirer();
  }
}

const toursTermines: Record<string, unknown>[] = [];

/** La boucle : une occasion a prendre, un cycle a faire avancer. */
async function tour(): Promise<void> {
  verifierJour();
  const t = maintenantPlace();

  for (const c of [...cycles.values()]) {
    // Remplissage estime par la file, utilise SEULEMENT a blanc : armes, c est
    // le canal `user` qui dit la verite.
    if (c.aBlanc) {
      c.servieYes = c.yes.servieEstimee;
      c.servieNo = c.no.servieEstimee;
    }
    const yesFait = c.servieYes >= c.parts;
    const noFait = c.servieNo >= c.parts;

    if (yesFait && noFait) {
      c.etat = 'COMPLET';
      bilan.ensemblesComplets += c.parts;
      bilan.acquisUsdc += (c.margeViseeCents / 100) * c.parts;
      emettre('COMPLET', `ENSEMBLE COMPLET sur ${c.slug.replace('btc-updown-5m-', '')} — ${c.parts} paires a ${c.margeViseeCents}c, soit ${((c.margeViseeCents / 100) * c.parts).toFixed(2)} USDC verrouilles`, {
        slug: c.slug,
        parts: c.parts,
        margeCents: c.margeViseeCents,
        gainUsdc: Number(((c.margeViseeCents / 100) * c.parts).toFixed(4)),
        delaiMs: Date.now() - c.ouvertA,
      });
      clore(c);
      continue;
    }

    if (c.servieYes > 0 || c.servieNo > 0) {
      if (c.etat !== 'BOITEUX') {
        c.etat = 'BOITEUX';
        emettre('BOITEUX', `⚠️ une seule jambe servie sur ${c.slug.replace('btc-updown-5m-', '')} (${c.servieYes > 0 ? 'YES' : 'NO'}, ${Math.max(c.servieYes, c.servieNo)} parts)`, { slug: c.slug });
      }
      await traiterBoiteux(c);
      continue;
    }

    // Rien de servi, echeance atteinte : on retire et on passe.
    if (c.fin - t < reglages.echeanceSortieS) {
      if (passeur && !c.aBlanc) {
        await passeur.retirer(c.jetonYes);
        await passeur.retirer(c.jetonNo);
      }
      c.etat = 'EXPIRE';
      emettre('EXPIRE', `${c.slug.replace('btc-updown-5m-', '')} echu sans remplissage — file parcourue ${c.yes.vue()['avancementPct'] ?? '?'} % / ${c.no.vue()['avancementPct'] ?? '?'} %`, {
        slug: c.slug,
        fileYes: c.yes.vue(),
        fileNo: c.no.vue(),
      });
      clore(c);
    }
  }

  // 🔴 ON CHERCHE DES OCCASIONS DANS TOUS LES CAS, arme ou pas : c est tout
  // l interet du mode a blanc, voir decider ce que le moteur ferait. Ce qui
  // change, c est que `passeur.autorise` rend faux — et c est LUI qui empeche
  // l ordre de partir, pas une branche ici. Il n y a donc pas deux chemins,
  // un « sec » et un « reel », qui pourraient divergier.
  //
  // 🔴 ET LES DEUX MODES NE TOURNENT JAMAIS ENSEMBLE. Ils se disputeraient le
  // meme carnet et le meme plafond de parts, et le bilan melangerait un gain
  // GARANTI (ensemble complet) avec un gain ESPERE (aller-retour).
  //
  // 🔴 ET FERMER PASSE AVANT OUVRIR. Regle de Raoul (02/12/2026) : « quand un
  // ordre est execute il doit chercher a le closer avant de chercher un autre
  // cycle ». Deux choses la servent :
  //
  //   1. `avancerTours()` / la boucle des cycles tourne AVANT la recherche
  //      d occasions, dans le meme tour. Deja le cas.
  //   2. Et tant qu on DETIENT des parts non revendues, on n ouvre RIEN
  //      ailleurs. Ca manquait : la sortie passait avant l entree sur le MEME
  //      marche, mais rien n empechait d ouvrir sur le marche B pendant qu une
  //      position etait nue sur le A — on accumulait des positions a solder au
  //      lieu d en solder une.
  //
  // ⚠️ La regle porte sur l EXPOSITION, pas sur les cycles ouverts : une
  // cotation posee et non servie n est pas une position et ne bloque rien.
  if (reglages.mode === 'ALLER_RETOUR') {
    await avancerTours();
    if (!bloqueParExposition()) for (const m of marchesSuivis) await tenterTour(m);
  } else {
    if (!bloqueParExposition()) for (const m of marchesSuivis) await tenterOuvrir(m);
  }
}

/** Dernier instant ou l on a DIT qu on etait bloque. Evite de le repeter 4x/s. */
let dernierBlocageDit = 0;

/**
 * Vrai si l on detient des parts non revendues et que les reglages interdisent
 * d ouvrir dans cet etat. On le DIT, au plus une fois par 10 s : un bot qui
 * cesse d ouvrir sans expliquer pourquoi a l air casse.
 */
/**
 * Les parts qu on DETIENT et qui ne sont pas encore soldees, avec leur
 * provenance. Fonction PURE : elle n emet rien, pour pouvoir etre appelee
 * depuis la publication de l etat sans y produire d effet de bord.
 */
function partsASolder(): { parts: number; ou: string[] } {
  let parts = 0;
  const ou: string[] = [];
  for (const x of tours.values()) {
    const n = x.achetees - x.vendues;
    if (n > 0) {
      parts += n;
      ou.push(`${x.slug.replace('btc-updown-5m-', '')} ${x.cote} (${n})`);
    }
  }
  // En mode ensembles, une jambe servie seule est exactement la meme situation :
  // l ECART entre les deux jambes est la part nue.
  for (const c of cycles.values()) {
    const n = Math.abs(c.servieYes - c.servieNo);
    if (n > 0) {
      parts += n;
      ou.push(`${c.slug.replace('btc-updown-5m-', '')} (jambe seule, ${n})`);
    }
  }
  return { parts, ou };
}

function bloqueParExposition(): boolean {
  if (reglages.ouvrirSiExpose) return false;
  const { parts, ou } = partsASolder();
  if (parts === 0) return false;

  if (Date.now() - dernierBlocageDit > 10_000) {
    dernierBlocageDit = Date.now();
    emettre('ETAT', `on ne cherche PAS de nouveau cycle : ${parts} part(s) encore a solder — ${ou.join(', ')}`, {
      partsASolder: parts,
      ou,
    });
  }
  return true;
}

// ═══════════════════════════════════════════════════════ le flux de la place

function brancher(jetons: string[]): void {
  if (jetons.length === 0) return;
  const s = new WebSocket(WSS);
  ws = s;
  s.addEventListener('open', () => {
    s.send(JSON.stringify({ assets_ids: jetons, type: 'market' }));
    L(`WSS marche ouvert, ${jetons.length} jetons`);
  });
  s.addEventListener('message', (ev: MessageEvent) => {
    trames += 1;
    derniereTrame = Date.now();
    carnets.avaler(typeof ev.data === 'string' ? ev.data : String(ev.data));
  });
  s.addEventListener('error', () => emettre('ENNUI', 'WSS marche en erreur'));
  s.addEventListener('close', () => {
    if (ws !== s) return;
    reconnexions += 1;
    emettre('ENNUI', 'WSS marche ferme, rebranchement dans 2 s');
    setTimeout(() => brancher(jetons), 2_000);
  });
}

async function rafraichirMarches(): Promise<void> {
  let m: Marche[];
  try {
    // 🔴 `resteMiniS` : on n accepte QUE des marches qui vivront assez pour
    // qu un cycle y tienne. Sans lui, les creneaux partaient sur un marche
    // fini depuis 5 minutes et un autre a 4 secondes de la fin — voir
    // l en-tete de `marchesAVenir`. On exige l echeance de sortie plus une
    // marge : ouvrir pile a l echeance n aurait aucun sens.
    m = await marchesAVenir(Math.max(1, reglages.marchesSimultanes), reglages.echeanceSortieS + 30);
  } catch (e) {
    emettre('ENNUI', `decouverte des marches : ${e instanceof Error ? e.message : String(e)}`);
    return;
  }
  const neuf = m.map((x) => x.slug).sort().join(',');
  const vieux = marchesSuivis.map((x) => x.slug).sort().join(',');
  if (neuf === vieux) return;

  // Un marche disparu de la liste est fini : ses cycles doivent etre soldes.
  const vivants = new Set(m.map((x) => x.slug));
  for (const c of [...cycles.values()]) {
    if (vivants.has(c.slug)) continue;
    c.etat = 'EXPIRE';
    emettre('EXPIRE', `${c.slug.replace('btc-updown-5m-', '')} a disparu de la liste des marches ouverts`, { slug: c.slug });
    clore(c);
  }
  // 🔴 Et les allers-retours AUSSI. Les oublier ici laisserait un tour pointer
  // un marche termine : sa position ne serait plus jamais coupee, et ses parts
  // resteraient comptees dans le plafond pour toujours.
  for (const x of [...tours.values()]) {
    if (vivants.has(x.slug)) continue;
    if (passeur) await passeur.retirer(x.jeton);
    x.etat = 'EXPIRE';
    x.tFin = Date.now();
    emettre('EXPIRE', `${x.slug.replace('btc-updown-5m-', '')} ${x.cote} a disparu de la liste — ${x.achetees - x.vendues} part(s) non soldee(s)`, {
      slug: x.slug,
      nonSoldees: x.achetees - x.vendues,
    });
    cloreTour(x);
  }

  marchesSuivis = m;
  emettre('MARCHES', `${m.length} marche(s) : ${m.map((x) => x.slug.replace('btc-updown-5m-', '')).join(' ')}`, {
    marches: m.map((x) => ({ slug: x.slug, fin: x.fin, resteS: x.fin - maintenantPlace() })),
  });

  // 🔴 CHAUFFER CHAQUE MARCHE NEUF, ET C EST MESURE.
  //
  // `createLimitOrder` n est local QUE si le SDK a deja les metadonnees du
  // marche : il interroge `clob/markets-by-token/<id>` pour le tick et le
  // negRisk, et met en cache par MARCHE. Mesure du 02/12/2026 : 164,1 ms sur
  // un marche jamais vu, 2,5 ms sur la seconde jambe du MEME marche, 2,4 ms a
  // chaud. Les marches tournant toutes les 300 s, la premiere pose sur chaque
  // marche neuf arriverait donc 57 fois trop tard.
  //
  // ⚠️ J avais d abord conclu « cout par PROCESSUS » en n ayant teste que la
  // seconde jambe du meme marche — qui partage le cache. Il a fallu un SECOND
  // marche pour voir la verite.
  //
  // On signe donc un ordre par jeton neuf, et on le JETTE : `createLimitOrder`
  // n envoie rien a la place, il ne fait que remplir ce cache.
  if (passeur) {
    for (const x of m) {
      for (const jeton of x.jetons) {
        if (chauffes.has(jeton)) continue;
        chauffes.add(jeton);
        const dt = await passeur.chauffer(jeton);
        if (dt > 50) emettre('ETAT', `marche ${x.slug.replace('btc-updown-5m-', '')} chauffe en ${dt.toFixed(0)} ms — la prochaine signature y sera locale`);
      }
    }
    // La table ne doit pas grossir indefiniment : 8 jetons par heure.
    if (chauffes.size > 400) chauffes.clear();
  }

  // Le canal ne sait pas s abonner en plus : on reprend une ligne neuve.
  const ancien = ws as { close?: () => void } | null;
  ws = null;
  try {
    ancien?.close?.();
  } catch {
    /* deja ferme */
  }
  brancher(m.flatMap((x) => [x.jetons[0], x.jetons[1]]));
}

// ═══════════════════════════════════════ le canal `user` : nos vrais fills
//
// 🔴 C est la SEULE verite sur notre remplissage. L estimation de file de
// `PlaceEnFile` sert a decider d attendre ou d annuler ; elle ne sert jamais a
// croire qu on est servi. Et `traderSide` dit si on a ete MAKER ou TAKER —
// c est ce qui rend le bilan des frais exact au lieu d etre suppose.

async function suivreNosOrdres(p: Passeur): Promise<void> {
  // On passe par le client du passeur : le meme, donc la meme auth L2.
  const client = (p as unknown as { client: { subscribe: (s: readonly { topic: 'user' }[]) => Promise<AsyncIterable<unknown>> } }).client;
  for (;;) {
    try {
      const handle = await client.subscribe([{ topic: 'user' }]);
      emettre('ETAT', 'canal `user` ouvert — les remplissages viennent de la place, plus d estimation');
      for await (const brut of handle) {
        const ev = brut as { type?: string; payload?: Record<string, unknown> };
        const pay = ev.payload ?? {};

        if (ev.type === 'order') {
          const jeton = String(pay['assetId'] ?? '');
          const servie = Number(pay['sizeMatched'] ?? 0);
          const prix = Number(pay['price'] ?? 0);

          // 🔴 LA CAISSE, SUR DES FAITS. `sizeMatched` est CUMULE : on ne
          // compte que le DELTA depuis la derniere fois, sinon un ordre rempli
          // en trois fois compterait trois fois son volume. Et `side` vient
          // d un `order`, donc c est NOTRE cote — pas une devinette.
          const idOrdre = String(pay['id'] ?? '');
          const notreCote = String(pay['side'] ?? '');
          if (idOrdre && Number.isFinite(servie) && Number.isFinite(prix) && prix > 0) {
            const deja = remplisComptes.get(idOrdre) ?? 0;
            const delta = servie - deja;
            if (delta > 0) {
              remplisComptes.set(idOrdre, servie);
              if (notreCote === 'BUY') {
                caisse.achatsUsdc += delta * prix;
                caisse.partsAchetees += delta;
              } else if (notreCote === 'SELL') {
                caisse.ventesUsdc += delta * prix;
                caisse.partsVendues += delta;
              } else {
                // 🔴 Une cote qu on ne sait pas lire ne doit PAS entrer dans la
                // caisse : on prefere un trou visible a un chiffre faux.
                emettre('ENNUI', `remplissage de cote inconnue (« ${notreCote} ») sur ${delta} parts a ${prix} — NON compte dans la caisse`, { idOrdre, cote: notreCote, delta, prix });
              }
            }
            // La table ne doit pas grossir indefiniment.
            if (remplisComptes.size > 2000) remplisComptes.clear();
          }
          for (const c of cycles.values()) {
            if (c.aBlanc) continue;
            if (c.jetonYes === jeton && Math.round(prix * 100) === c.centsYes) {
              c.servieYes = servie;
              c.yes.confirmerRemplissage(servie);
            } else if (c.jetonNo === jeton && Math.round(prix * 100) === c.centsNo) {
              c.servieNo = servie;
              c.no.confirmerRemplissage(servie);
            } else continue;
            emettre('REMPLISSAGE', `${servie} parts servies a ${prix} (${String(pay['orderEventType'] ?? '')})`, {
              slug: c.slug,
              jeton,
              prix,
              servie,
              statut: String(pay['status'] ?? ''),
            });
          }

          // ═══════════════════════════════════════════════════════════════
          // 🔴 ET LES ALLERS-RETOURS. C EST ICI QUE LA VENTE PART.
          //
          // Pas dans la boucle de 250 ms : l attendre ajouterait jusqu a
          // 250 ms a la SEULE etape qui compte — du remplissage de l achat a
          // la cotation de sortie. On agit donc sur la trame elle-meme.
          const cents = Math.round(prix * 100);
          for (const x of tours.values()) {
            if (x.aBlanc || x.jeton !== jeton) continue;
            if (cents === x.centsAchat) {
              // L ACHAT est servi : la vente pre-signee part tout de suite.
              if (servie > x.achetees) {
                x.fileAchat.confirmerRemplissage(servie);
                emettre('REMPLISSAGE', `ACHAT servi : ${servie}/${x.parts} parts a ${prix}`, { slug: x.slug, servie, prix });
                void surRemplissageAchat(x, servie);
              }
            } else if (cents === x.centsVente) {
              // La VENTE est servie : la boucle se ferme au prochain tour.
              if (servie > x.vendues) {
                x.vendues = servie;
                emettre('REMPLISSAGE', `VENTE servie : ${servie}/${x.parts} parts a ${prix}`, { slug: x.slug, servie, prix });
              }
            }
          }
          continue;
        }

        if (ev.type === 'trade') {
          const bps = Number(pay['feeRateBps'] ?? 0);
          const taille = Number(pay['size'] ?? 0);
          const prix = Number(pay['price'] ?? 0);
          const cote = String(pay['traderSide'] ?? '?');
          // 🔴 Le frais tel que la place l a VRAIMENT preleve. La formule
          // `0,05 × p × (1 − p)` est notre modele ; ceci est la facture.
          const frais = Number.isFinite(bps) ? (bps / 10_000) * prix * taille : 0;
          bilan.fraisUsdc += frais;
          // Les frais n ont pas de cote : ils sortent, point. Pas d ambiguite ici.
          caisse.fraisUsdc += frais;
          if (cote === 'MAKER' && bps > 0) {
            emettre('ENNUI', `🔴 un echange MAKER porte ${bps} bps de frais — la doc dit que le maker ne paie rien.`, { bps, prix, taille });
          }
          emettre('REMPLISSAGE', `echange ${cote} ${taille}@${prix}, frais ${bps} bps (${frais.toFixed(4)} USDC)`, {
            cote,
            taille,
            prix,
            bps,
            fraisUsdc: Number(frais.toFixed(6)),
            statut: String(pay['status'] ?? ''),
          });
        }
      }
      emettre('ENNUI', 'canal `user` termine, reabonnement dans 3 s');
    } catch (e) {
      emettre('ENNUI', `canal \`user\` : ${e instanceof Error ? e.message : String(e)}`);
    }
    await new Promise((r) => setTimeout(r, 3_000));
  }
}

// ═══════════════════════════════════════════════════════════════ l etat publie

function vueMarches(): Record<string, unknown>[] {
  const t = maintenantPlace();
  return marchesSuivis.map((m) => {
    const yes = carnets.connu(m.jetons[0]);
    const no = carnets.connu(m.jetons[1]);
    const marge = yes && no ? margeCents(yes, no) : null;
    const cycle = cycles.get(m.slug);
    const hautDe = (c: CarnetJeton | undefined, achat: boolean) =>
      (c?.haut(3, achat) ?? []).map((n) => ({ prix: enPrix(n.cents), taille: n.taille }));
    return {
      slug: m.slug,
      court: m.slug.replace('btc-updown-5m-', ''),
      resteS: m.fin - t,
      margeCents: marge,
      yes: {
        achat: yes?.meilleurAchat() === null || yes === undefined ? null : enPrix(yes.meilleurAchat()!),
        vente: yes?.meilleureVente() === null || yes === undefined ? null : enPrix(yes.meilleureVente()!),
        achats: hautDe(yes, true),
        ventes: hautDe(yes, false),
        ageMs: yes?.ageMs() ?? null,
        ancre: yes?.ancre ?? false,
        desaccords: yes?.desaccords ?? 0,
      },
      no: {
        achat: no?.meilleurAchat() === null || no === undefined ? null : enPrix(no.meilleurAchat()!),
        vente: no?.meilleureVente() === null || no === undefined ? null : enPrix(no.meilleureVente()!),
        achats: hautDe(no, true),
        ventes: hautDe(no, false),
        ageMs: no?.ageMs() ?? null,
        ancre: no?.ancre ?? false,
        desaccords: no?.desaccords ?? 0,
      },
      cycle: cycle
        ? {
            etat: cycle.etat,
            aBlanc: cycle.aBlanc,
            parts: cycle.parts,
            margeViseeCents: cycle.margeViseeCents,
            depuisMs: Date.now() - cycle.ouvertA,
            fileYes: cycle.yes.vue(),
            fileNo: cycle.no.vue(),
          }
        : null,
    };
  });
}

function etatComplet(): Record<string, unknown> {
  const silenceMs = derniereTrame ? Date.now() - derniereTrame : null;
  return {
    horodatage: new Date().toISOString(),
    // 🔴 L etat d armement est le premier champ : c est ce que la page doit
    // montrer le plus gros.
    arme: reglages.arme,
    peutAgir: peutAgir(),
    coupeCircuit,
    aBlancCar: !reglages.arme ? 'desarme' : coupeCircuit ? 'coupe-circuit' : sourceReglages !== 'fichier' ? 'reglages non lus' : null,
    reglages,
    sourceReglages,
    ennuiReglages,
    passeurPresent: passeur !== null,
    passeurArme: passeur?.arme ?? false,
    compteOrdres: passeur?.compte ?? null,
    flux: { trames, silenceMs, reconnexions, carnets: carnets.taille, vivant: silenceMs !== null && silenceMs < 10_000 },
    // 🔴 Ce que le bot a VERIFIE, et ce qu il a trouve manquant. Un compteur
    // d ordres disparus qui monte dit que la place laisse tomber nos cotations.
    reconciliation: { tours: reconciliations, ordresDisparus, orphelins: nbOrphelins, periodeMs: PERIODE_RECONCILIATION_MS },
    // 🔴 LA CAISSE, A COTE DU BILAN ET JAMAIS FONDUE DEDANS. Le bilan dit ce
    // qu on CROYAIT faire (prix vises) ; la caisse dit ce qui est reellement
    // entre et sorti. Quand les deux divergent, c est la caisse qui a raison,
    // et l ecart est l information la plus utile de la page.
    caisse: {
      ...caisse,
      achatsUsdc: Number(caisse.achatsUsdc.toFixed(4)),
      ventesUsdc: Number(caisse.ventesUsdc.toFixed(4)),
      fraisUsdc: Number(caisse.fraisUsdc.toFixed(4)),
      inventaireParts: inventaire(),
      valeurInventaireUsdc: valeurInventaire() === null ? null : Number((valeurInventaire() as number).toFixed(4)),
      encaisseUsdc: Number(caisseNette().toFixed(4)),
      // Resultat tout compris : encaisse + ce que vaut le stock restant.
      resultatAvecStockUsdc: valeurInventaire() === null ? null : Number((caisseNette() + (valeurInventaire() as number)).toFixed(4)),
      // 🔴 L ECART entre le modele et les faits. S il n est pas quasi nul, le
      // bilan ment quelque part et il faut savoir ou.
      ecartAvecBilanUsdc: valeurInventaire() === null ? null : Number((caisseNette() + (valeurInventaire() as number) - bilanNet()).toFixed(4)),
    },
    bilan: {
      ...bilan,
      netUsdc: Number(bilanNet().toFixed(4)),
      acquisUsdc: Number(bilan.acquisUsdc.toFixed(4)),
      realiseUsdc: Number(bilan.realiseUsdc.toFixed(4)),
      // 🔴 Publie A PART du net : c est une estimation sur des jambes PORTEES,
      // pas un montant encaisse. La page l affiche comme telle.
      perteEstimeePorteeUsdc: Number(bilan.perteEstimeePorteeUsdc.toFixed(4)),
      fraisUsdc: Number(bilan.fraisUsdc.toFixed(4)),
    },
    marches: vueMarches(),
    cyclesEnVol: cycles.size,
    // 🔴 Pourquoi le moteur n ouvre rien, le cas echeant. Un bot qui cesse
    // d ouvrir sans expliquer pourquoi a l air casse.
    bloqueParExposition: !reglages.ouvrirSiExpose && partsASolder().parts > 0,
    partsASolder: partsASolder(),
    // ═══ LES ALLERS-RETOURS EN COURS, avec leur latence mesuree saut par saut.
    //
    // 🔴 `reactionMs` est LE chiffre : du remplissage de l achat a la vente
    // acceptee par la place. C est ce que « le plus vite possible » veut dire
    // en pratique, et le plancher est l aller-retour reseau (~32 ms du VPS),
    // pas notre code.
    tours: [...tours.values()].map((x) => ({
      slug: x.slug,
      court: x.slug.replace('btc-updown-5m-', ''),
      cote: x.cote,
      etat: x.etat,
      aBlanc: x.aBlanc,
      parts: x.parts,
      prixAchat: enPrix(x.centsAchat),
      prixVente: enPrix(x.centsVente),
      spreadCents: x.centsVente - x.centsAchat,
      achetees: x.achetees,
      vendues: x.vendues,
      ventePreSignee: x.venteSignee !== null,
      requotes: x.requotes,
      gainSiBoucle: Number((gainAllerRetourMaker(x.centsVente - x.centsAchat) * x.parts).toFixed(4)),
      resteS: x.fin - maintenantPlace(),
      depuisMs: Date.now() - x.tDecision,
      // Temps passe EXPOSE : achete et pas encore revendu. C est la fenetre de
      // risque, et elle est bornee par delaiCoupeMs.
      exposeMs: x.tRemplissage === null || x.vendues >= x.achetees ? null : Date.now() - x.tRemplissage,
      coupeDansMs: x.tRemplissage === null ? null : Math.max(0, reglages.delaiCoupeMs - (Date.now() - x.tRemplissage)),
      latence: {
        achatMs: x.latence.achatMs === null ? null : Math.round(x.latence.achatMs),
        signatureVenteMs: x.latence.signatureVenteMs === null ? null : Number(x.latence.signatureVenteMs.toFixed(1)),
        venteMs: x.latence.venteMs === null ? null : Math.round(x.latence.venteMs),
        reactionMs: x.tRemplissage === null || x.tVentePosee === null ? null : x.tVentePosee - x.tRemplissage,
      },
      file: x.fileAchat.vue(),
    })),
    toursTermines: toursTermines.slice(-30).reverse(),
    termines: termines.slice(-40).reverse(),
    journal: journal.slice(-80).reverse(),
  };
}

// ═══════════════════════════════════════════════════════════════ le serveur
//
// Loopback uniquement. C est `src/api.ts` qui l expose au monde, derriere son
// jeton et derriere Cloudflare.

function servir(): void {
  const serveur = createServer((req, res) => {
    const chemin = new URL(req.url ?? '/', 'http://x').pathname.replace(/\/+$/, '') || '/';

    if (chemin === '/flux') {
      // SSE. 🔴 `X-Accel-Buffering: no` est OBLIGATOIRE : sans lui nginx
      // bufferise la reponse et la page ne recoit rien avant plusieurs
      // kilo-octets — un flux « live » qui arrive par paquets de 4 ko.
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      abonnes.add(res);
      // L etat complet d abord : une page qui arrive ne doit pas attendre le
      // prochain evenement pour afficher quelque chose.
      res.write(`event: ETAT\ndata: ${JSON.stringify(etatComplet())}\n\n`);
      req.on('close', () => abonnes.delete(res));
      return;
    }

    if (chemin === '/etat') {
      const corps = JSON.stringify(etatComplet());
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }).end(corps);
      return;
    }

    if (chemin === '/sante') {
      const silence = derniereTrame ? Date.now() - derniereTrame : null;
      // 🔴 Un moteur qui tourne sans recevoir une seule trame est MORT, pas
      // sain : meme porte que celle du collecteur.
      const vivant = silence !== null && silence < 30_000;
      res.writeHead(vivant ? 200 : 503, { 'content-type': 'application/json' }).end(
        JSON.stringify({ vivant, arme: reglages.arme, coupeCircuit, silenceMs: silence, trames, cyclesEnVol: cycles.size, abonnes: abonnes.size }, null, 2),
      );
      return;
    }

    res.writeHead(404).end('non');
  });
  serveur.listen(PORT, HOTE, () => L(`moteur sur ${HOTE}:${PORT} — /flux (SSE), /etat, /sante`));
}

// ═══════════════════════════════════════════════════════════════ le demarrage

async function principal(): Promise<void> {
  servir();
  await relireReglages();
  L(`reglages : ${sourceReglages}${ennuiReglages ? ` (${ennuiReglages})` : ''}`);

  try {
    decalagePlace = (await heureDeLaPlace()) * 1000 - Date.now();
    L(`decalage avec l heure de la place : ${Math.round(decalagePlace)} ms`);
  } catch {
    L('heure de la place illisible : on garde l horloge locale');
  }

  // 🔴 LE PASSEUR RECOIT `peutAgir` COMME PORTE, pas un booleen.
  //
  // La premiere version l ouvrait avec `arme: true` en laissant `peutAgir()`
  // decider ailleurs — et la branche « a blanc » de `tour()` appelait quand
  // meme `poserPaire()`. Le mode a blanc postait donc DE VRAIS ORDRES.
  // Avec un predicat, la decision ne vit qu a un endroit : le passeur demande
  // a chaque appel, et il n y a aucun chemin qui le contourne.
  try {
    passeur = await Passeur.ouvrir({ autorise: peutAgir, plafondParMinute: Number(process.env.PLAFOND_ORDRES_MIN ?? 60) });
    // La chauffe se fait PAR MARCHE, dans `rafraichirMarches()` : voir la
    // mesure du 02/12/2026 qui s y trouve. La chauffer ici avec un jeton
    // bidon ne servirait a rien — c est le cache du marche qui compte.
    void suivreNosOrdres(passeur);
    const ouverts = await passeur.ordresOuverts();
    if (ouverts.length) {
      // 🔴 Des ordres d un tir precedent survivent a un redemarrage. Les
      // laisser, c est tenir des cotations dont le moteur ne sait rien.
      // `force` parce que CE processus ne les a pas postes.
      emettre('ENNUI', `${ouverts.length} ordre(s) ouvert(s) au demarrage, heritage d un tir precedent — retrait`);
      await passeur.toutRetirer(true);
    }
  } catch (e) {
    passeur = null;
    emettre('ENNUI', `pas de passeur : ${e instanceof Error ? e.message : String(e)} — le moteur observe et decide, il ne peut rien poster`);
  }

  await rafraichirMarches();

  const minuteurs = [
    setInterval(() => void relireReglages(), PERIODE_REGLAGES_MS),
    setInterval(() => void rafraichirMarches(), 20_000),
    setInterval(() => void tour(), PERIODE_DECISION_MS),
    setInterval(() => {
      if (ws?.readyState === WebSocket.OPEN) ws.send('PING');
    }, 10_000),
    // L etat complet, pour que la page reste juste meme sans evenement.
    setInterval(() => {
      const trame = `event: ETAT\ndata: ${JSON.stringify(etatComplet())}\n\n`;
      for (const res of abonnes) {
        try {
          res.write(trame);
        } catch {
          abonnes.delete(res);
        }
      }
    }, 1_000),
    // Battement SSE : un commentaire garde la ligne ouverte a travers nginx,
    // Cloudflare et les proxys qui coupent une connexion muette.
    setInterval(() => {
      for (const res of abonnes) {
        try {
          res.write(': battement\n\n');
        } catch {
          abonnes.delete(res);
        }
      }
    }, 15_000),
  ];

  const arreter = async (signal: string): Promise<void> => {
    L(`${signal} : on retire tout et on ferme.`);
    for (const t of minuteurs) clearInterval(t);
    // 🔴 On NE PART PAS en laissant des cotations vivantes. Un moteur arrete
    // dont les ordres restent au carnet est la pire situation : plus personne
    // ne suit la file, et une jambe peut etre servie seule.
    if (passeur) {
      const r = await passeur.toutRetirer();
      L(`${r.annules} ordre(s) retire(s)${r.ennui ? ` — ENNUI : ${r.ennui}` : ''}`);
      passeur.fermer();
    }
    process.exit(0);
  };
  process.on('SIGTERM', () => void arreter('SIGTERM'));
  process.on('SIGINT', () => void arreter('SIGINT'));
}

await principal();
