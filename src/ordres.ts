// LE PASSEUR D ORDRES. C est la seule piece du depot qui engage de l argent.
//
// ═══ CE QUI EST MESURE (02/12/2026, sondes/sonde-signature.mjs) ═══
//
// 🟢 `createLimitOrder` SIGNE SANS RESEAU : 2,4 ms median a chaud.
//
// 🔴 MAIS LE COUT A FROID EST PAR MARCHE — 164 ms sur un marche jamais vu,
//    contre 2,5 ms sur la seconde jambe du MEME marche. Le SDK interroge
//    `clob/markets-by-token/<id>` pour le tick et le negRisk, et met en cache
//    par marche. D ou `chauffer()`, appele par le moteur a chaque decouverte.
//    ⚠️ Cet en-tete a dit « par PROCESSUS » un moment : conclusion tiree en
//    n ayant teste que la seconde jambe du meme marche, qui partage le cache.
//
// 🟢 Et comme signer est local, on peut PRE-SIGNER : `preSigner()` prepare un
//    ordre et `posterSigne()` l envoie. Sur un aller-retour, la vente est donc
//    prete AVANT que l achat ne soit servi, et il ne reste que l envoi (~32 ms
//    du VPS) entre le remplissage et la cotation de sortie.
//
// 🟢 Budget d une pose depuis le VPS : 2,4 ms de signature + ~32 ms d aller-
//    retour vers la place = ~35 ms entre la trame qui decide et l ordre pose.
//    Depuis ce poste Windows ce serait ~85 ms : le bot tourne sur le VPS.
//
// 🟢 `cancelMarketOrders` : 212 ms median depuis ce poste, donc ~80 ms depuis
//    le VPS. C est la vitesse a laquelle on retire nos deux cotations, et donc
//    ce que coute une seconde d inattention : 0,09 cent de mouvement du
//    sous-jacent pendant l annulation (26,5 cents/minute mesure).
//
// ═══ LES TROIS REGLES QUI NE SE NEGOCIENT PAS ═══
//
// 🔴 1. `postOnly: true` SUR TOUTE JAMBE MAKER. La marge taker est NEGATIVE
//    (−1,05 cent mesure) : etre pris pour un taker par accident transforme un
//    cycle gagnant en perte. Avec `postOnly`, la place REFUSE l ordre en
//    `post_only_would_cross` — rien plutot qu une perte. La SEULE exception est
//    la completion volontaire d une jambe seule, ou l on VEUT croiser ; elle
//    passe par `prendre()`, qui le dit dans son nom.
//
// 🔴 2. `arme: false` PAR DEFAUT. A blanc, tout est calcule, decide et
//    journalise, et `postOrders` n est JAMAIS appele. Un passeur qui demarre
//    arme parce que sa configuration manquait est la facon dont de l argent
//    part sans decision.
//
// 🔴 3. UN PLAFOND DE CADENCE DUR, dans cette classe et pas ailleurs. Une
//    boucle qui s emballe peut poster des centaines d ordres a 35 ms l unite.
//    Le plafond est ici parce que c est le seul passage obligatoire.

import { createSecureClient, WalletType, OrderSide, OrderPostStatus, type SignedOrder } from '@polymarket/client';
import { privateKey } from '@polymarket/client/viem';

/**
 * `ApiKeyCreds.key` est un type NOMINAL du SDK (`Tagged<string,'ApiKey'>`) et
 * aucun constructeur n en est exporte. Meme marquage que dans `src/etat.ts`.
 */
type CleApi = string & { readonly __tag: 'ApiKey' };

type Client = Awaited<ReturnType<typeof createSecureClient>>;

export type Jambe = {
  jeton: string;
  /** En cents entiers : le tick vaut 0,01 et rien de plus fin n existe. */
  cents: number;
  parts: number;
};

export type Pose = {
  jambe: Jambe;
  ok: boolean;
  /** `live` = au carnet, maker. `matched` = il a croise. */
  statut: string | null;
  ordreId: string | null;
  /** Code de refus de la place, ex. `post_only_would_cross`. */
  refus: string | null;
  message: string | null;
};

export type ResultatPaire = {
  aBlanc: boolean;
  poses: [Pose, Pose];
  /** Les deux jambes acceptees et au carnet. */
  completes: boolean;
  /** Une seule acceptee : l autre a ete annulee aussitot. Voir `rattrapage`. */
  boiteuse: boolean;
  rattrapage: string | null;
  /** Millisecondes entre la decision et la reponse de la place. */
  dureeMs: number;
};

const L = (...a: unknown[]): void => console.log(new Date().toISOString(), '[ordres]', ...a);
const prixDe = (cents: number): number => Number((cents / 100).toFixed(2));

/**
 * `close()` existe a l EXECUTION mais pas dans le type de `SecureClient` : le
 * SDK ne le declare pas. On passe par une vue, comme `src/etat.ts` le fait
 * deja — la valeur ne change pas, seule l etiquette manque.
 */
const fermerClient = (c: Client): void => (c as unknown as { close?: () => void }).close?.();

/**
 * Décrit une erreur SANS en perdre la cause.
 *
 * 🔴 `e.message` seul ne suffit pas, et ça a coûté un journal illisible le
 * 02/12/2026 : le moteur publiait « exception / exception » et la vraie raison
 * n existait nulle part. Les erreurs du SDK portent leur nom de classe
 * (`RequestRejectedError`, `RateLimitError`, `TransportError`…), parfois un
 * `code`, un `status`, un corps de réponse, et une `cause` imbriquée — et
 * c est là que se trouve ce qui s est réellement passé.
 *
 * Un message d erreur qui ne nomme pas sa cause fait chercher pendant une
 * heure ce qu une ligne aurait dit.
 */
export function decrireErreur(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  const bouts: string[] = [`${e.name}: ${e.message}`];
  const o = e as unknown as Record<string, unknown>;
  for (const clef of ['code', 'status', 'statusCode', 'errorCode', 'detail', 'body', 'response']) {
    const v = o[clef];
    if (v === undefined || v === null) continue;
    const texte = typeof v === 'object' ? JSON.stringify(v) : String(v);
    if (texte && texte !== '{}' && texte !== '[object Object]') bouts.push(`${clef}=${texte.slice(0, 300)}`);
  }
  // La `cause` porte souvent la vraie erreur réseau ou la réponse du serveur.
  if (o['cause'] instanceof Error) bouts.push(`cause=${decrireErreur(o['cause'])}`);
  else if (o['cause'] !== undefined && o['cause'] !== null) bouts.push(`cause=${String(o['cause']).slice(0, 300)}`);
  return bouts.join(' | ');
}

export class Passeur {
  private client: Client;
  /**
   * 🔴 LA PORTE, ET ELLE EST ICI PARCE QUE C EST LE SEUL PASSAGE OBLIGE.
   *
   * Ce n est pas un booleen fige mais un PREDICAT, consulte a CHAQUE appel.
   * Raison vecue : la premiere version prenait `arme: boolean` au
   * constructeur, et le moteur l ouvrait a `true` en laissant un AUTRE
   * drapeau decider s il faut poster. Sa branche « a blanc » appelait quand
   * meme `poserPaire()` — donc le mode a blanc postait DE VRAIS ORDRES.
   * Trouve le 02/12/2026, avant le premier tir.
   *
   * Avec un predicat, la decision ne vit plus a deux endroits : qui veut
   * poster passe par ici, et ici demande toujours.
   */
  autorise: () => boolean;
  /** Plafond dur d ordres postes par minute, toutes jambes confondues. */
  readonly plafondParMinute: number;
  /**
   * Vrai des qu un ordre REEL est parti depuis ce processus. C est ce qui
   * decide si une annulation a quelque chose a annuler — voir `retirer()`.
   */
  private aPoste = false;

  private fenetre = 0;
  private posesDansLaFenetre = 0;
  /** Compteurs publies dans le flux de la page. */
  readonly compte = { posees: 0, refusees: 0, annulees: 0, prises: 0, bloqueesParPlafond: 0, aBlanc: 0 };

  /** Lecture commode pour les journaux et pour l etat publie. */
  get arme(): boolean {
    return this.autorise();
  }

  private constructor(client: Client, autorise: () => boolean, plafondParMinute: number) {
    this.client = client;
    this.autorise = autorise;
    this.plafondParMinute = plafondParMinute;
  }

  /**
   * Ouvre un passeur. La porte d identite est ICI et elle est bloquante.
   *
   * 🔴 Le SDK accepte N IMPORTE QUELLE cle pour n importe quel portefeuille : il
   * classe par derivation d adresse, sans un seul appel a la chaine, et retombe
   * en SILENCE sur `{ SESSION_KEY, DEPOSIT_WALLET }` quand rien ne correspond.
   * Or `walletType` choisit le TYPE DE SIGNATURE des ordres : une mauvaise cle
   * ne leve pas, elle SIGNE FAUX. Et la porte evidente —
   * `client.account.wallet === adresseDemandee` — compare l entree a elle-meme
   * et passe au vert sur une cle aleatoire. La seule qui mord est `signerType`.
   */
  static async ouvrir(options: { autorise?: () => boolean; plafondParMinute?: number } = {}): Promise<Passeur> {
    const cle = process.env.POLYMARKET_PRIVATE_KEY ?? '';
    const portefeuille = process.env.POLYMARKET_WALLET ?? '';
    if (!/^0x[0-9a-fA-F]{64}$/.test(cle)) throw new Error('POLYMARKET_PRIVATE_KEY absente ou malformee');
    if (!/^0x[0-9a-fA-F]{40}$/.test(portefeuille)) throw new Error('POLYMARKET_WALLET absente ou malformee');

    const k = process.env.POLYMARKET_CLOB_API_KEY;
    const s = process.env.POLYMARKET_CLOB_SECRET;
    const p = process.env.POLYMARKET_CLOB_PASSPHRASE;
    // Deux branches explicites : `credentials` appartient a une union
    // discriminee, qu un spread conditionnel casserait au typage.
    const client =
      k && s && p
        ? await createSecureClient({ signer: privateKey(cle), wallet: portefeuille, credentials: { key: k as CleApi, secret: s, passphrase: p } })
        : await createSecureClient({ signer: privateKey(cle), wallet: portefeuille });

    const a = client.account;
    if (a.signerType !== 'OWNER') {
      fermerClient(client);
      throw new Error(`le SDK classe le signataire en ${a.signerType}, pas OWNER : cette cle ne controle pas ce portefeuille`);
    }
    if (a.walletType !== WalletType.POLY_PROXY) {
      fermerClient(client);
      throw new Error(`type de portefeuille ${a.walletType}, attendu POLY_PROXY : les ordres seraient signes du mauvais type`);
    }

    // 🔴 Defaut : TOUJOURS FAUX. Un passeur ouvert sans predicat n engage rien.
    // C est le seul defaut acceptable : si l appelant oublie de le fournir, on
    // observe, on ne depense pas.
    const passeur = new Passeur(client, options.autorise ?? (() => false), options.plafondParMinute ?? 60);
    L(`ouvert — OWNER sur POLY_PROXY, plafond ${passeur.plafondParMinute}/min, autorise=${passeur.arme}`);
    return passeur;
  }

  /**
   * CHAUFFE un jeton : remplit le cache de metadonnees du SDK pour son marche,
   * pour que la premiere pose reelle n ait pas a l attendre.
   *
   * 🔴 Mesure du 02/12/2026 : `createLimitOrder` interroge
   * `clob/markets-by-token/<id>` pour le tick et le negRisk, et met en cache
   * PAR MARCHE — 164,1 ms sur un marche jamais vu, 2,5 ms sur la seconde jambe
   * du MEME marche. Les marches tournant toutes les 300 s, sans cette chauffe
   * la premiere pose de chaque marche neuf arrive 57 fois trop tard.
   *
   * On signe un ordre et on le JETTE : `createLimitOrder` n envoie RIEN a la
   * place. Aucun ordre n est pose, meme passeur autorise.
   */
  async chauffer(jeton: string): Promise<number> {
    const t = performance.now();
    try {
      await this.client.createLimitOrder({ assetId: jeton, price: 0.5, size: 5, side: OrderSide.BUY, postOnly: true });
    } catch (e) {
      L(`chauffe en echec (sans consequence) : ${e instanceof Error ? e.message : String(e)}`);
    }
    const dt = performance.now() - t;
    L(`chauffe ${dt.toFixed(1)} ms`);
    return dt;
  }

  /** Vrai si le plafond de cadence laisse passer `combien` ordres de plus. */
  private plafondLaissePasser(combien: number): boolean {
    const f = Math.floor(Date.now() / 60_000);
    if (f !== this.fenetre) {
      this.fenetre = f;
      this.posesDansLaFenetre = 0;
    }
    if (this.posesDansLaFenetre + combien > this.plafondParMinute) return false;
    this.posesDansLaFenetre += combien;
    return true;
  }

  /**
   * POSE LES DEUX JAMBES EN MAKER, en UN SEUL appel a la place.
   *
   * 🔴 `postOrders` accepte 1 a 15 ordres et c est ce qui reduit le plus la
   * fenetre ou une seule jambe est vivante : les deux partent dans la meme
   * requete. Mais ce n est PAS atomique — la place repond un verdict PAR
   * ordre, dans l ordre de la demande. Une jambe peut etre acceptee et l autre
   * refusee (`post_only_would_cross` quand le carnet a bouge entre la decision
   * et l arrivee). On se retrouve alors BOITEUX des la pose, pas seulement au
   * remplissage — et on annule la jambe survivante tout de suite.
   */
  async poserPaire(yes: Jambe, no: Jambe): Promise<ResultatPaire> {
    const t0 = performance.now();

    if (!this.arme) {
      this.compte.aBlanc += 1;
      L(`A BLANC — aurait pose ${yes.parts}@${prixDe(yes.cents)} et ${no.parts}@${prixDe(no.cents)} (marge ${100 - yes.cents - no.cents}c)`);
      const faux = (j: Jambe): Pose => ({ jambe: j, ok: true, statut: 'a_blanc', ordreId: null, refus: null, message: null });
      return { aBlanc: true, poses: [faux(yes), faux(no)], completes: true, boiteuse: false, rattrapage: null, dureeMs: performance.now() - t0 };
    }

    if (!this.plafondLaissePasser(2)) {
      this.compte.bloqueesParPlafond += 1;
      L(`🔴 PLAFOND ATTEINT (${this.plafondParMinute}/min) : rien n est poste.`);
      const bloque = (j: Jambe): Pose => ({ jambe: j, ok: false, statut: null, ordreId: null, refus: 'plafond_local', message: `plafond de cadence du passeur atteint : ${this.plafondParMinute} ordres/min. Il se remet a zero a la minute suivante. S il est atteint, c est que quelque chose reessaie en boucle — ce n est pas le plafond qu il faut lever.` });
      return { aBlanc: false, poses: [bloque(yes), bloque(no)], completes: false, boiteuse: false, rattrapage: null, dureeMs: performance.now() - t0 };
    }

    const signer = (j: Jambe) =>
      this.client.createLimitOrder({
        assetId: j.jeton,
        price: prixDe(j.cents),
        size: j.parts,
        side: OrderSide.BUY,
        postOnly: true,
      });

    let reponses;
    try {
      // Les deux signatures en parallele : elles sont locales (2,4 ms), donc
      // c est surtout la lisibilite qui y gagne.
      const [sYes, sNo] = await Promise.all([signer(yes), signer(no)]);
      reponses = await this.client.postOrders([sYes, sNo]);
    } catch (e) {
      const msg = decrireErreur(e);
      this.compte.refusees += 2;
      L(`🔴 la pose a leve : ${msg}`);

      // 🔴 UNE EXCEPTION A L ENVOI EST LE SEUL MOMENT OU ON NE SAIT PAS SON
      // PROPRE ETAT. `postOrders` peut lever APRES que la place ait accepte —
      // coupure reseau sur la reponse, reponse illisible, delai depasse. Les
      // ordres seraient alors VIVANTS au carnet, et le moteur, croyant avoir
      // echoue, ne les suivrait ni ne les annulerait JAMAIS. Des cotations
      // orphelines sur un compte reel, sans personne pour les surveiller.
      //
      // On va donc DEMANDER a la place ce qu elle a, au lieu de le supposer.
      let orphelins = 0;
      try {
        const ouverts = await this.ordresOuverts();
        const nos = new Set([`${yes.jeton}@${yes.cents}`, `${no.jeton}@${no.cents}`]);
        const trouves = ouverts.filter((o) => nos.has(`${o.jeton}@${o.cents}`));
        orphelins = trouves.length;
        if (orphelins > 0) {
          L(`🔴🔴 ${orphelins} ordre(s) ORPHELIN(S) : la pose a leve mais la place les a ACCEPTES. Annulation.`);
          this.aPoste = true;
          for (const jeton of new Set(trouves.map((o) => o.jeton))) {
            const r = await this.client.cancelMarketOrders({ assetId: jeton });
            this.compte.annulees += r.canceled.length;
          }
        }
      } catch (e2) {
        // On n a pas pu verifier : c est pire que l exception initiale, et il
        // faut que ca se voie.
        L(`🔴🔴 et la VERIFICATION a leve aussi (${decrireErreur(e2)}) — on ne sait pas si des ordres sont vivants.`);
        orphelins = -1;
      }

      const detail =
        orphelins > 0 ? `${msg} — ${orphelins} ordre(s) etaient partis quand meme, annules`
        : orphelins < 0 ? `${msg} — ETAT INCONNU : impossible de verifier si des ordres sont vivants`
        : `${msg} — verifie : aucun ordre n est parti`;
      const echec = (j: Jambe): Pose => ({ jambe: j, ok: false, statut: null, ordreId: null, refus: 'exception', message: detail });
      return { aBlanc: false, poses: [echec(yes), echec(no)], completes: false, boiteuse: false, rattrapage: null, dureeMs: performance.now() - t0 };
    }

    const lire = (r: unknown, j: Jambe): Pose => {
      const o = (r ?? {}) as Record<string, unknown>;
      const ok = o['ok'] === true;
      const statut = typeof o['status'] === 'string' ? o['status'] : null;
      // 🔴 Un ordre `postOnly` ne PEUT PAS croiser : la place le refuse avant.
      // Si on voit quand meme `matched`, c est que `postOnly` n a pas ete
      // honore — on a paye des frais takers sans l avoir voulu. Ca doit crier,
      // pas passer dans un journal.
      if (ok && statut === OrderPostStatus.MATCHED) {
        L(`🔴🔴 ANOMALIE : un ordre postOnly rend status=matched sur ${j.jeton.slice(0, 12)}… — nous avons ete TAKER contre notre gre.`);
      }
      return {
        jambe: j,
        ok,
        statut,
        ordreId: typeof o['orderId'] === 'string' ? o['orderId'] : null,
        refus: !ok && typeof o['code'] === 'string' ? o['code'] : null,
        message: !ok && typeof o['message'] === 'string' ? o['message'] : null,
      };
    };

    const poses: [Pose, Pose] = [lire(reponses[0], yes), lire(reponses[1], no)];
    const nOk = poses.filter((p) => p.ok).length;
    this.compte.posees += nOk;
    this.compte.refusees += 2 - nOk;
    // Des qu un ordre reel est accepte, une annulation a du travail. Voir
    // `retirer()` : c est ce drapeau qui remplace la porte d armement la-bas.
    if (nOk > 0) this.aPoste = true;

    let rattrapage: string | null = null;
    if (nOk === 1) {
      // 🔴 Boiteux DES LA POSE. On retire la jambe survivante immediatement :
      // la garder, c est tenir un pari directionnel qu on n a jamais voulu.
      const survivante = poses.find((p) => p.ok)!;
      try {
        const r = await this.client.cancelMarketOrders({ assetId: survivante.jambe.jeton });
        this.compte.annulees += r.canceled.length;
        rattrapage = `jambe survivante annulee (${r.canceled.length} ordre(s))`;
        L(`⚠️ une seule jambe acceptee — ${rattrapage}`);
      } catch (e) {
        rattrapage = `ANNULATION EN ECHEC : ${e instanceof Error ? e.message : String(e)}`;
        L(`🔴 ${rattrapage} — une jambe est VIVANTE et seule.`);
      }
    }

    const dureeMs = performance.now() - t0;
    if (nOk === 2) L(`posee en ${dureeMs.toFixed(0)} ms — ${yes.parts}@${prixDe(yes.cents)} + ${no.parts}@${prixDe(no.cents)}, marge ${100 - yes.cents - no.cents}c`);

    return { aBlanc: false, poses, completes: nOk === 2, boiteuse: nOk === 1, rattrapage, dureeMs };
  }

  /**
   * PREND la jambe opposee : complete volontairement une jambe seule en
   * croisant le carnet.
   *
   * 🔴 C est le SEUL endroit du depot ou `postOnly` est FAUX, et c est
   * delibere : on veut croiser. Ca coute les frais takers —
   * `0,05 × p × (1 − p)`, soit 1,25 cent la part a p = 0,50 — et l appelant
   * doit avoir verifie avec `gainNetCompletionTaker()` que l operation reste
   * gagnante APRES ce frais. Le prix passe ici est un PLAFOND : on n accepte
   * pas plus cher, donc un carnet qui a bouge fait echouer la prise au lieu de
   * la payer trop cher.
   */
  async prendre(jeton: string, centsMax: number, parts: number): Promise<Pose> {
    const jambe: Jambe = { jeton, cents: centsMax, parts };
    if (!this.arme) {
      this.compte.aBlanc += 1;
      L(`A BLANC — aurait PRIS ${parts}@${prixDe(centsMax)} sur ${jeton.slice(0, 12)}…`);
      return { jambe, ok: true, statut: 'a_blanc', ordreId: null, refus: null, message: null };
    }
    if (!this.plafondLaissePasser(1)) {
      this.compte.bloqueesParPlafond += 1;
      return { jambe, ok: false, statut: null, ordreId: null, refus: 'plafond_local', message: `plafond de cadence du passeur atteint : ${this.plafondParMinute} ordres/min. Il se remet a zero a la minute suivante. S il est atteint, c est que quelque chose reessaie en boucle — ce n est pas le plafond qu il faut lever.` };
    }
    try {
      // Un ordre limite AU PRIX MAXIMAL acceptable, sans `postOnly` : il croise
      // ce qui est a ce prix ou mieux, et ne depasse jamais ce plafond.
      const r = await this.client.placeLimitOrder({ assetId: jeton, price: prixDe(centsMax), size: parts, side: OrderSide.BUY });
      const o = r as unknown as Record<string, unknown>;
      const ok = o['ok'] === true;
      if (ok) {
        this.compte.prises += 1;
        this.aPoste = true;
      } else this.compte.refusees += 1;
      L(`${ok ? 'PRISE' : '🔴 prise refusee'} ${parts}@${prixDe(centsMax)} — statut ${String(o['status'] ?? o['code'] ?? '?')}`);
      return {
        jambe,
        ok,
        statut: typeof o['status'] === 'string' ? o['status'] : null,
        ordreId: typeof o['orderId'] === 'string' ? o['orderId'] : null,
        refus: !ok && typeof o['code'] === 'string' ? o['code'] : null,
        message: !ok && typeof o['message'] === 'string' ? o['message'] : null,
      };
    } catch (e) {
      const msg = decrireErreur(e);
      this.compte.refusees += 1;
      L(`🔴 la prise a leve : ${msg}`);
      return { jambe, ok: false, statut: null, ordreId: null, refus: 'exception', message: msg };
    }
  }

  /**
   * VEND des parts qu on DETIENT.
   *
   * 🔴 Il manquait, et son absence etait un trou reel : sans lui, une jambe
   * seule a l echeance etait PORTEE jusqu a la resolution — la perte maximale,
   * pas la perte coupee. Le passeur n achetait que.
   *
   * `maker: true`  -> `postOnly`, on se POSE a `cents` et on attend. Gratuit
   *                   (le maker ne paie rien), mais rien ne garantit d etre
   *                   servi. C est la jambe de sortie d un aller-retour.
   * `maker: false` -> on CROISE vers le bas pour sortir maintenant. `cents` est
   *                   alors un PLANCHER : on n accepte pas moins. Ca coute les
   *                   frais takers (0,05 × p × (1 − p), soit 1,25 cent la part
   *                   a p = 0,50). C est la COUPE.
   *
   * ⚠️ La place verifie le solde de parts : vendre ce qu on ne detient pas est
   * refuse, ce n est pas une vente a decouvert.
   */
  async vendre(jeton: string, cents: number, parts: number, maker: boolean): Promise<Pose> {
    const jambe: Jambe = { jeton, cents, parts };
    if (!this.autorise()) {
      this.compte.aBlanc += 1;
      L(`A BLANC — aurait VENDU ${parts}@${prixDe(cents)} (${maker ? 'maker' : 'en croisant'})`);
      return { jambe, ok: true, statut: 'a_blanc', ordreId: null, refus: null, message: null };
    }
    if (!this.plafondLaissePasser(1)) {
      this.compte.bloqueesParPlafond += 1;
      return { jambe, ok: false, statut: null, ordreId: null, refus: 'plafond_local', message: `plafond de cadence du passeur atteint : ${this.plafondParMinute} ordres/min. Il se remet a zero a la minute suivante. S il est atteint, c est que quelque chose reessaie en boucle — ce n est pas le plafond qu il faut lever.` };
    }
    try {
      const r = await this.client.placeLimitOrder(
        maker
          ? { assetId: jeton, price: prixDe(cents), size: parts, side: OrderSide.SELL, postOnly: true }
          : { assetId: jeton, price: prixDe(cents), size: parts, side: OrderSide.SELL },
      );
      return this.lireUneReponse(r, jambe, maker ? 'VENTE maker' : 'VENTE en croisant');
    } catch (e) {
      const msg = decrireErreur(e);
      this.compte.refusees += 1;
      L(`🔴 la vente a leve : ${msg}`);
      return { jambe, ok: false, statut: null, ordreId: null, refus: 'exception', message: msg };
    }
  }

  /**
   * SIGNE un ordre sans le poster, pour le tenir PRET A PARTIR.
   *
   * 🔴 C est la seule facon d approcher « le plus vite possible ». Signer coute
   * 2,4 ms et poster ~32 ms depuis le VPS : en pre-signant la jambe de sortie
   * pendant que l entree attend, on retire ces 2,4 ms du chemin critique, et
   * surtout on retire le RISQUE qu une signature a froid (164 ms sur un marche
   * neuf) tombe au pire moment.
   *
   * ⚠️ Un ordre signe porte un `salt` unique : il est a USAGE UNIQUE. Le poster
   * deux fois ne double pas la position, la place refuse le second.
   *
   * ⚠️ Et son PRIX est fige a la signature. Si le carnet bouge entre-temps, il
   * faut re-signer — c est a l appelant de le decider, pas a cette methode.
   */
  async preSigner(jeton: string, cents: number, parts: number, vente: boolean): Promise<{ ordre: SignedOrder; dureeMs: number } | { ordre: null; dureeMs: number; ennui: string }> {
    const t0 = performance.now();
    try {
      const ordre = await this.client.createLimitOrder({
        assetId: jeton,
        price: prixDe(cents),
        size: parts,
        side: vente ? OrderSide.SELL : OrderSide.BUY,
        postOnly: true,
      });
      return { ordre, dureeMs: performance.now() - t0 };
    } catch (e) {
      return { ordre: null, dureeMs: performance.now() - t0, ennui: decrireErreur(e) };
    }
  }

  /**
   * Poste un ordre DEJA SIGNE. C est le chemin le plus court qui existe vers la
   * place : il ne reste que l aller-retour reseau.
   */
  async posterSigne(ordre: SignedOrder, jambe: Jambe, quoi: string): Promise<Pose & { dureeMs: number }> {
    const t0 = performance.now();
    if (!this.autorise()) {
      this.compte.aBlanc += 1;
      L(`A BLANC — aurait poste l ordre pre-signe (${quoi})`);
      return { jambe, ok: true, statut: 'a_blanc', ordreId: null, refus: null, message: null, dureeMs: 0 };
    }
    if (!this.plafondLaissePasser(1)) {
      this.compte.bloqueesParPlafond += 1;
      return { jambe, ok: false, statut: null, ordreId: null, refus: 'plafond_local', message: `plafond de cadence du passeur atteint : ${this.plafondParMinute} ordres/min. Il se remet a zero a la minute suivante. S il est atteint, c est que quelque chose reessaie en boucle — ce n est pas le plafond qu il faut lever.`, dureeMs: performance.now() - t0 };
    }
    try {
      const r = await this.client.postOrder(ordre);
      const pose = this.lireUneReponse(r, jambe, quoi);
      return { ...pose, dureeMs: performance.now() - t0 };
    } catch (e) {
      const msg = decrireErreur(e);
      this.compte.refusees += 1;
      L(`🔴 l envoi de l ordre pre-signe a leve : ${msg}`);
      return { jambe, ok: false, statut: null, ordreId: null, refus: 'exception', message: msg, dureeMs: performance.now() - t0 };
    }
  }

  /**
   * Lit UNE reponse de la place. Mise en commun parce que les trois chemins
   * (prendre, vendre, posterSigne) doivent traiter `matched` de la MEME facon —
   * et c est le genre de verification qu on oublie dans une branche sur trois.
   */
  private lireUneReponse(r: unknown, jambe: Jambe, quoi: string): Pose {
    const o = (r ?? {}) as Record<string, unknown>;
    const ok = o['ok'] === true;
    const statut = typeof o['status'] === 'string' ? o['status'] : null;
    if (ok) {
      this.aPoste = true;
      this.compte.posees += 1;
    } else this.compte.refusees += 1;
    L(`${ok ? quoi : `🔴 ${quoi} refusee`} ${jambe.parts}@${prixDe(jambe.cents)} — ${String(statut ?? o['code'] ?? '?')}`);
    return {
      jambe,
      ok,
      statut,
      ordreId: typeof o['orderId'] === 'string' ? o['orderId'] : null,
      refus: !ok && typeof o['code'] === 'string' ? o['code'] : null,
      message: !ok && typeof o['message'] === 'string' ? o['message'] : null,
    };
  }

  /**
   * Retire nos cotations sur un jeton. ~80 ms depuis le VPS.
   *
   * 🔴 CETTE METHODE N EST PAS DERRIERE LA PORTE D ARMEMENT, et c est tout le
   * point. La premiere version testait `if (!this.arme)` ici : desarmer rendait
   * donc le predicat faux AVANT l appel, et « eteindre » ne retirait RIEN —
   * les cotations restaient vivantes au carnet, sans personne pour suivre leur
   * file. Trouve le 02/12/2026 en meme temps que la porte du mode a blanc.
   *
   * La garde juste est `aPoste` : si ce processus n a jamais poste d ordre
   * reel, il n a rien a annuler, et on evite d appeler la place pour rien.
   */
  async retirer(jeton: string): Promise<{ annules: number; refuses: number; dureeMs: number; ennui: string | null }> {
    const t0 = performance.now();
    if (!this.aPoste) return { annules: 0, refuses: 0, dureeMs: 0, ennui: null };
    try {
      const r = await this.client.cancelMarketOrders({ assetId: jeton });
      const annules = r.canceled.length;
      const refuses = Object.keys(r.notCanceled ?? {}).length;
      this.compte.annulees += annules;
      return { annules, refuses, dureeMs: performance.now() - t0, ennui: null };
    } catch (e) {
      return { annules: 0, refuses: 0, dureeMs: performance.now() - t0, ennui: decrireErreur(e) };
    }
  }

  /**
   * TOUT retirer. C est le bouton d arret : appele au desarmement, au
   * coupe-circuit, et a l extinction du processus.
   *
   * 🔴 PAS derriere la porte d armement non plus, et pour la meme raison :
   * c est precisement au moment ou l on desarme qu il faut que ca marche.
   * `force` passe outre `aPoste` — au demarrage on veut pouvoir nettoyer les
   * ordres herites d un tir precedent, que CE processus n a pas postes.
   *
   * ⚠️ `cancelAll` vise le PORTEFEUILLE ENTIER, pas seulement nos marches. Sur
   * ce compte c est voulu — il ne sert qu a ca — mais s il portait un jour des
   * positions prises a la main, elles sauteraient aussi.
   */
  async toutRetirer(force = false): Promise<{ annules: number; ennui: string | null }> {
    if (!this.aPoste && !force) return { annules: 0, ennui: null };
    try {
      const r = await this.client.cancelAll();
      this.compte.annulees += r.canceled.length;
      L(`tout retire : ${r.canceled.length} ordre(s)`);
      return { annules: r.canceled.length, ennui: null };
    } catch (e) {
      const msg = decrireErreur(e);
      L(`🔴 retrait total en echec : ${msg}`);
      return { annules: 0, ennui: msg };
    }
  }

  /**
   * Nos ordres ouverts, tels que la PLACE les voit. C est la verite sur notre
   * remplissage (`sizeMatched`) — l estimation de file de `PlaceEnFile` ne sert
   * qu a decider d attendre, jamais a croire qu on est servi.
   */
  async ordresOuverts(): Promise<{ id: string; jeton: string; cents: number; taille: number; servie: number; statut: string }[]> {
    const page = await this.client.listOpenOrders().firstPage();
    return page.items.map((o) => ({
      id: o.id,
      jeton: String(o.assetId),
      cents: Math.round(Number(o.price) * 100),
      taille: Number(o.originalSize),
      servie: Number(o.sizeMatched),
      statut: o.status,
    }));
  }

  fermer(): void {
    fermerClient(this.client);
  }
}
