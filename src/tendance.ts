// LA TENDANCE D UN JETON, et elle est PURE : on lui donne des echanges et des
// hauts de carnet, elle rend une direction. Aucune horloge, aucun reseau — donc
// eprouvable sur des trames enregistrees. Voir `sondes/epreuve-tendance.mjs`.
//
// ═══ CE QUI EST MESURE, ET IL FALLAIT LE MESURER ═══
//
// 🔴 `side` d un `last_trade_price` EST LA COTE DU TAKER, pas celle du maker.
//    Mesure du 02/12/2026 sur 472 echanges reels
//    (`donnees/brut-2026-11-30T20-15-02-611Z.jsonl`), en confrontant chaque
//    echange au haut de carnet connu juste avant :
//
//      BUY  -> trade AU ASK : 302    BUY  -> trade au bid :  9
//      SELL -> trade AU BID :  75    SELL -> trade au ask :  2
//
//    Soit 97 % dans les deux sens. `BUY` veut donc dire « quelqu un a paye le
//    ask », c est-a-dire une pression HAUSSIERE. Si ca avait ete la cote du
//    maker, toute la detection aurait ete INVERSEE — un bot qui achete
//    exactement quand le marche vend. C est la premiere chose a verifier si ce
//    fichier est un jour porte sur un autre marche.
//
// ⚠️ 388 BUY contre 84 SELL sur la meme periode : le flux est DESEQUILIBRE en
//    nombre d echanges. Un seuil de tendance a « plus de 50 % d achats » serait
//    donc atteint presque tout le temps et ne dirait rien. D ou
//    `tendanceMiniPct`, et d ou la seconde condition : le meilleur ask doit
//    AVOIR BOUGE dans le bon sens. Une pression sans mouvement de prix n est
//    pas une tendance, c est du bruit.

export type Direction = 'HAUSSIERE' | 'BAISSIERE' | 'NEUTRE';

export type Lecture = {
  direction: Direction;
  /** Part des echanges agressifs A L ACHAT dans la fenetre, en %. */
  achatsPct: number;
  /** Echanges comptes. En dessous de la fenetre demandee, on ne conclut pas. */
  echanges: number;
  /** Deplacement du meilleur ask sur la fenetre, en cents. Signe. */
  deriveAskCents: number;
  /** Pourquoi cette direction — la phrase qui part au journal. */
  pourquoi: string;
};

/**
 * La fenetre glissante d un jeton. Deux memoires : les `N` derniers echanges,
 * et les `N` derniers hauts de carnet.
 */
export class Tendance {
  /** `true` = achat agressif (le taker a paye le ask). */
  private echanges: boolean[] = [];
  /** Meilleur ask releve a chaque echange, pour mesurer la derive. */
  private asks: number[] = [];
  private garde: number;

  constructor(fenetre: number) {
    this.garde = Math.max(3, Math.floor(fenetre));
  }

  /** La fenetre a change de taille au panel : on la suit sans tout perdre. */
  redimensionner(fenetre: number): void {
    const n = Math.max(3, Math.floor(fenetre));
    if (n === this.garde) return;
    this.garde = n;
    this.tailler();
  }

  /**
   * Un echange vient de passer. `cote` est la cote du TAKER telle que le flux la
   * nomme — voir l en-tete : `BUY` = pression haussiere.
   *
   * 🔴 Une cote qu on ne sait pas lire n entre PAS dans la fenetre. La compter
   * comme une vente par defaut biaiserait la tendance vers le bas sans que rien
   * ne le dise.
   */
  echange(cote: string, meilleurAsk: number | null): boolean {
    const c = cote.toUpperCase();
    if (c !== 'BUY' && c !== 'SELL') return false;
    this.echanges.push(c === 'BUY');
    this.asks.push(meilleurAsk ?? Number.NaN);
    this.tailler();
    return true;
  }

  private tailler(): void {
    while (this.echanges.length > this.garde) this.echanges.shift();
    while (this.asks.length > this.garde) this.asks.shift();
  }

  /**
   * La direction, ou `NEUTRE`. DEUX conditions, et les deux sont necessaires :
   * la pression des takers, ET un deplacement du meilleur ask. Voir l en-tete
   * pour pourquoi la pression seule ne suffit pas.
   */
  lire(fenetre: number, miniPct: number, askActuel: number | null): Lecture {
    this.redimensionner(fenetre);
    const n = this.echanges.length;
    if (n < this.garde) {
      return {
        direction: 'NEUTRE',
        achatsPct: 0,
        echanges: n,
        deriveAskCents: 0,
        pourquoi: `${n}/${this.garde} echanges dans la fenetre — pas encore de quoi conclure`,
      };
    }
    const achats = this.echanges.filter(Boolean).length;
    const achatsPct = Math.round((achats / n) * 1000) / 10;

    // La derive de l ask : du plus ancien ask connu de la fenetre a maintenant.
    const anciens = this.asks.filter((a) => Number.isFinite(a));
    const premier = anciens[0];
    const derive = premier !== undefined && askActuel !== null ? askActuel - premier : 0;

    const hausse = achatsPct >= miniPct && derive > 0;
    const baisse = 100 - achatsPct >= miniPct && derive < 0;
    const direction: Direction = hausse ? 'HAUSSIERE' : baisse ? 'BAISSIERE' : 'NEUTRE';
    const pourquoi = hausse
      ? `${achatsPct} % d achats agressifs sur ${n} echanges et l ask a monte de ${derive} cent(s)`
      : baisse
        ? `${(100 - achatsPct).toFixed(1)} % de ventes agressives sur ${n} echanges et l ask a baisse de ${-derive} cent(s)`
        : `${achatsPct} % d achats sur ${n} echanges, ask ${derive > 0 ? '+' : ''}${derive} cent(s) — rien de net (il faut ${miniPct} % ET un ask qui bouge)`;
    return { direction, achatsPct, echanges: n, deriveAskCents: derive, pourquoi };
  }

  /** Pour la page : ce que la fenetre contient a cet instant. */
  vue(): Record<string, unknown> {
    return { echanges: this.echanges.length, fenetre: this.garde };
  }
}
