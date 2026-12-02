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
import { lire as lireReglages, gainNetCompletionTaker, perteSortieTaker, DEFAUTS, type Reglages } from './reglages.ts';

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
  genre: 'MARCHES' | 'OCCASION' | 'POSE' | 'FILE' | 'REMPLISSAGE' | 'COMPLET' | 'BOITEUX' | 'COMPLETION' | 'COUPE' | 'EXPIRE' | 'REGLAGES' | 'ARME' | 'ENNUI' | 'ETAT';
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
  /** Frais takers reellement preleves, lus dans `feeRateBps` du canal `user`. */
  fraisUsdc: 0,
  completions: 0,
  /** Parts engagees a cet instant, toutes jambes confondues. */
  partsEnVol: 0,
};
const bilanNet = (): number => bilan.acquisUsdc + bilan.realiseUsdc - bilan.fraisUsdc;

function verifierJour(): void {
  const j = new Date().toISOString().slice(0, 10);
  if (j === bilan.jour) return;
  // Le coupe-circuit est quotidien : un nouveau jour remet les compteurs, mais
  // on le DIT, sinon un desarmement de la veille semblerait sans cause.
  emettre('ETAT', `nouveau jour : bilan remis a zero (la veille : ${bilanNet().toFixed(2)} USDC)`);
  Object.assign(bilan, {
    jour: j, acquisUsdc: 0, ensemblesComplets: 0, realiseUsdc: 0, jambesSoldees: 0,
    perteEstimeePorteeUsdc: 0, jambesPortees: 0, fraisUsdc: 0, completions: 0,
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

// ═══════════════════════════════════════════════════════════════ la decision

/**
 * Cherche une occasion sur un marche, et la prend si elle tient.
 *
 * L ordre des portes compte : les moins cheres d abord, pour que la boucle a
 * 250 ms ne fasse rien 99 % du temps.
 */
async function tenterOuvrir(m: Marche): Promise<void> {
  if (cycles.has(m.slug)) return;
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
    const refus = resultat.poses.map((p) => p.refus ?? p.statut ?? '?').join(' / ');
    emettre('POSE', `REFUSEE sur ${m.slug.replace('btc-updown-5m-', '')} : ${refus}${resultat.rattrapage ? ` — ${resultat.rattrapage}` : ''}`, {
      slug: m.slug,
      refus,
      boiteuse: resultat.boiteuse,
      rattrapage: resultat.rattrapage,
      dureeMs: Math.round(resultat.dureeMs),
    });
    return;
  }

  const aBlanc = resultat?.aBlanc ?? true;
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

  // 🔴 LA VENTE N EST PAS IMPLEMENTEE, ET ON NE FAIT PAS SEMBLANT.
  //
  // Solder une jambe detenue demande un ordre `side: SELL`, que le passeur
  // n expose pas : il n ACHETE que des jambes. La premiere version appelait
  // ici `prendre(detenueJeton, bid, 0)` — un ACHAT de ZERO part sur la jambe
  // qu on detient, qui ne vend rien — puis inscrivait la perte en REALISE.
  // Le bilan affichait donc une perte encaissee pour une vente qui n avait
  // jamais eu lieu, et le net du jour etait FAUX. Trouve le 02/12/2026 en
  // relisant ce chemin.
  //
  // Tant que `vendre()` n existe pas, la seule chose honnete est de RETIRER la
  // cotation inutile, de dire que la jambe est PORTEE jusqu a la resolution —
  // ce qui est la perte MAXIMALE, pas la perte coupee — et de chiffrer cette
  // perte comme une ESTIMATION, dans un seau a part qui ne se melange pas au
  // realise.
  if (passeur) await passeur.retirer(manquanteJeton);
  c.etat = 'EXPIRE';
  if (perte !== null) {
    bilan.jambesPortees += partsDetenues;
    bilan.perteEstimeePorteeUsdc += perte * partsDetenues;
  }
  emettre(
    'COUPE',
    `🔴 jambe ${detenueEstYes ? 'YES' : 'NO'} seule a l echeance sur ${c.slug.replace('btc-updown-5m-', '')} : ` +
      `${partsDetenues} parts PORTEES jusqu a la resolution. La vente n est pas implementee (il faut side=SELL). ` +
      `Perte ESTIMEE si on avait pu vendre : ${perte === null ? 'carnet illisible' : `${(perte * 100).toFixed(2)}c/part`}.`,
    {
      slug: c.slug,
      parts: partsDetenues,
      perteEstimeeCents: perte === null ? null : Number((perte * 100).toFixed(2)),
      venteImplementee: false,
      portee: true,
    },
  );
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
  for (const m of marchesSuivis) await tenterOuvrir(m);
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
    m = await marchesAVenir(Math.max(1, reglages.marchesSimultanes));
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
