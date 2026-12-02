// Le CARNET COMPLET, et notre place dans la file d attente.
//
// Ce que ca resout. Le collecteur ne gardait que le HAUT de carnet, ce qui
// suffit a mesurer une marge mais pas a repondre a la seule question qui
// compte avant de poster : « combien de parts sont DEVANT nous a notre prix ? »
// La priorite est prix-puis-temps : tout ce qui est deja au niveau passe avant
// nous, et on ne sera servi qu une fois cette profondeur consommee.
//
// ═══ CE QUI EST MESURE (02/12/2026, sondes/sonde-carnet.mjs) ═══
//
// 🟢 `size` d un `price_change` est la taille TOTALE du niveau, pas un delta.
//    418 confrontations contre l instantane suivant, 67 270 changements
//    appliques : 16 niveaux faux en lecture ABSOLUE contre 10 754 en lecture
//    DELTA. On REMPLACE, on n additionne pas. (2e releve : 1 994
//    confrontations, 95 454 changements, 134 contre 28 810. Meme verdict.)
//
// 🟢 Un instantane `book` arrive toutes les 0,2 s par jeton (210 en 45 s), avec
//    jusqu a 99 niveaux. Le ré-ancrage est donc quasi continu : les deltas ne
//    servent qu a combler les 200 ms entre deux instantanes — ce qui est
//    exactement l echelle a laquelle on veut travailler.
//
// 🔴 Les deux jetons d un meme marche PARTAGENT UN LONG PREFIXE
//    (`752138281968…` pour les deux jambes). Tronquer un id de jeton pour
//    l afficher ou le comparer confond les deux cotes du marche.
//
// 🔴 Les niveaux arrivent dans un ORDRE PIEGEUX cote REST : le SDK documente
//    les `bids` en ordre CROISSANT et les `asks` en ordre DECROISSANT — le
//    meilleur niveau est le DERNIER du tableau. Mesure : `premier bid = 0.01,
//    dernier = 0.65`. On ne s y fie jamais : on prend le max et le min.

/**
 * Les prix sont gardes en CENTIMES ENTIERS. Le tick vaut 0,01, et comparer des
 * flottants ferait de 0,07 et 0,07000000000000001 deux niveaux distincts : le
 * carnet se dedoublerait silencieusement et la file compterait faux.
 */
export const enCents = (p: unknown): number => Math.round(Number(p) * 100);
export const enPrix = (c: number): number => c / 100;

type Ecouteur = {
  /** Un niveau a change de taille. `avant`/`apres` en parts. */
  niveau?: (achat: boolean, cents: number, avant: number, apres: number) => void;
  /** Un echange a eu lieu. `cote` est celle du TAKER tel que le flux la nomme. */
  echange?: (cents: number, taille: number, cote: string) => void;
};

export class CarnetJeton {
  readonly jeton: string;
  /** cents -> parts. */
  achats = new Map<number, number>();
  ventes = new Map<number, number>();

  /** Horodatage de la derniere trame recue, quelle qu elle soit. */
  dernierT = 0;
  instantanes = 0;
  changements = 0;
  /**
   * 🔴 Le compteur qui rend le carnet CROYABLE. Chaque `price_change` porte
   * `best_bid` et `best_ask` : on les confronte a notre propre reconstruction.
   * Un desaccord signifie que le carnet a derive — une trame perdue, un genre
   * non traite — et il faut cesser de s en servir jusqu au prochain instantane.
   * Sans ce temoin, un carnet faux afficherait une file fausse sans rien dire.
   */
  desaccords = 0;
  /** Faux jusqu au premier instantane, et remis a faux a chaque desaccord. */
  ancre = false;

  private ecouteurs: Ecouteur[] = [];

  constructor(jeton: string) {
    this.jeton = jeton;
  }

  ecouter(e: Ecouteur): () => void {
    this.ecouteurs.push(e);
    return () => {
      this.ecouteurs = this.ecouteurs.filter((x) => x !== e);
    };
  }

  /** Age du carnet en millisecondes. `null` s il n a jamais rien recu. */
  ageMs(maintenant = Date.now()): number | null {
    return this.dernierT ? maintenant - this.dernierT : null;
  }

  /**
   * 🔴 Le carnet est exploitable pour engager de l argent SEULEMENT si : il est
   * ancre, et sa derniere trame a moins de `fraicheurMs`. Un carnet vieux de
   * deux secondes decrit un marche qui a pu bouger de 0,9 cent (26,5 cents la
   * minute, mesure). On ne poste pas dessus.
   */
  exploitable(fraicheurMs = 1_500, maintenant = Date.now()): boolean {
    const age = this.ageMs(maintenant);
    return this.ancre && age !== null && age <= fraicheurMs;
  }

  /** Remplace tout par un instantane. C est le seul moyen de se ré-ancrer. */
  ancrer(bids: unknown, asks: unknown, t: number): void {
    this.achats = this.tableDe(bids);
    this.ventes = this.tableDe(asks);
    this.dernierT = t;
    this.instantanes += 1;
    this.ancre = true;
  }

  private tableDe(niveaux: unknown): Map<number, number> {
    const t = new Map<number, number>();
    if (!Array.isArray(niveaux)) return t;
    for (const n of niveaux) {
      if (typeof n !== 'object' || n === null) continue;
      const o = n as Record<string, unknown>;
      const taille = Number(o['size']);
      if (!Number.isFinite(taille) || taille <= 0) continue;
      t.set(enCents(o['price']), taille);
    }
    return t;
  }

  /**
   * Applique un changement de niveau. `taille` est la taille TOTALE du niveau
   * (mesure ci-dessus), donc on REMPLACE. Une taille nulle retire le niveau.
   */
  appliquer(prix: unknown, taille: unknown, achat: boolean, t: number): void {
    const cents = enCents(prix);
    const n = Number(taille);
    if (!Number.isFinite(cents) || !Number.isFinite(n)) return;
    const table = achat ? this.achats : this.ventes;
    const avant = table.get(cents) ?? 0;
    if (n > 0) table.set(cents, n);
    else table.delete(cents);
    this.dernierT = t;
    this.changements += 1;
    if (avant !== n) for (const e of this.ecouteurs) e.niveau?.(achat, cents, avant, n);
  }

  /**
   * Confronte notre reconstruction au haut de carnet annonce par la trame.
   * Rend `true` si ca concorde. Un desaccord DESANCRE le carnet : il ne sera
   * de nouveau exploitable qu au prochain instantane — dans 200 ms au pire.
   */
  verifierHaut(bestBid: unknown, bestAsk: unknown): boolean {
    const bb = Number(bestBid);
    const ba = Number(bestAsk);
    const notreA = this.meilleurAchat();
    const notreV = this.meilleureVente();
    // Une borne absente de la trame ne prouve rien : on ne juge que ce qui est la.
    const achatFaux = Number.isFinite(bb) && notreA !== null && enCents(bb) !== notreA;
    const venteFausse = Number.isFinite(ba) && notreV !== null && enCents(ba) !== notreV;
    if (achatFaux || venteFausse) {
      this.desaccords += 1;
      this.ancre = false;
      return false;
    }
    return true;
  }

  signalerEchange(prix: unknown, taille: unknown, cote: string, t: number): void {
    this.dernierT = t;
    const cents = enCents(prix);
    const n = Number(taille);
    if (!Number.isFinite(cents) || !Number.isFinite(n)) return;
    for (const e of this.ecouteurs) e.echange?.(cents, n, cote);
  }

  // 🔴 Max pour les achats, min pour les ventes — JAMAIS le premier element
  // d un tableau : l ordre des niveaux depend de la source.
  meilleurAchat(): number | null {
    let m: number | null = null;
    for (const c of this.achats.keys()) if (m === null || c > m) m = c;
    return m;
  }
  meilleureVente(): number | null {
    let m: number | null = null;
    for (const c of this.ventes.keys()) if (m === null || c < m) m = c;
    return m;
  }
  tailleA(cents: number, achat: boolean): number {
    return (achat ? this.achats : this.ventes).get(cents) ?? 0;
  }
  /** Profondeur cumulee des niveaux AU MOINS aussi bons que `cents`. */
  profondeurJusqua(cents: number, achat: boolean): number {
    let somme = 0;
    for (const [c, t] of achat ? this.achats : this.ventes) {
      if (achat ? c >= cents : c <= cents) somme += t;
    }
    return somme;
  }
  /** Les `combien` meilleurs niveaux, du meilleur au moins bon. */
  haut(combien: number, achat: boolean): { cents: number; taille: number }[] {
    const tout = [...(achat ? this.achats : this.ventes)].map(([cents, taille]) => ({ cents, taille }));
    tout.sort((a, b) => (achat ? b.cents - a.cents : a.cents - b.cents));
    return tout.slice(0, combien);
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// LA FILE D ATTENTE
//
// 🔴 Ce n est PAS un chiffre exact, et le pretendre serait mentir. Le flux
// publie des tailles AGREGEES par niveau : quand un niveau maigrit, rien ne dit
// si c est un echange (qui consomme par l AVANT, donc nous rapproche) ou une
// annulation (qui peut etre devant comme derriere nous).
//
// Alors on ne choisit pas : on tient les DEUX BORNES.
//
//   devantPessimiste — seuls les ECHANGES font avancer. Les annulations sont
//                      supposees derriere nous, donc sans effet.
//   devantOptimiste  — toute BAISSE du niveau fait avancer, echanges et
//                      annulations confondus, supposees devant nous.
//
// La verite est entre les deux, et `devantOptimiste <= devantPessimiste`
// toujours, puisqu une baisse inclut les echanges. La page affiche l intervalle.
//
// 🔴 Et ce qui est FACTUEL, c est notre REMPLISSAGE : il vient du canal `user`
// et de `sizeMatched`, pas de cette estimation. L estimation sert a decider
// d attendre ou d annuler ; elle ne sert jamais a croire qu on est servi.

export type Etape = 'POSE' | 'EN_FILE' | 'PARTIEL' | 'SERVI' | 'ANNULE';

export class PlaceEnFile {
  readonly jeton: string;
  readonly achat: boolean;
  readonly cents: number;
  /** Notre taille, en parts. */
  readonly notre: number;
  readonly creeA = Date.now();

  /** Profondeur relevee a l instant de la pose : tout cela est devant nous. */
  readonly devantAuDepart: number;

  devantPessimiste: number;
  devantOptimiste: number;
  /** Parts arrivees DERRIERE nous depuis la pose. Mesure l affluence. */
  derriere = 0;
  /** Estimation de ce qui nous a ete servi, par debordement de la file. */
  servieEstimee = 0;
  /** FAIT, venu du canal `user`. `null` tant qu aucune confirmation. */
  servieReelle: number | null = null;
  etape: Etape = 'POSE';

  private detacher: (() => void) | null = null;

  constructor(carnet: CarnetJeton, achat: boolean, cents: number, notre: number) {
    this.jeton = carnet.jeton;
    this.achat = achat;
    this.cents = cents;
    this.notre = notre;
    // 🔴 La profondeur est relevee MAINTENANT, avant que notre ordre n entre
    // dans l agregat. Des que la place l accepte, le niveau vaudra
    // `devantAuDepart + notre` : si on relevait apres, on se compterait
    // nous-memes comme etant devant nous.
    this.devantAuDepart = carnet.tailleA(cents, achat);
    this.devantPessimiste = this.devantAuDepart;
    this.devantOptimiste = this.devantAuDepart;

    const e: Ecouteur = {
      niveau: (estAchat, c, avant, apres) => {
        if (estAchat !== achat || c !== cents) return;
        // `avant`/`apres` incluent notre propre ordre une fois pose. On
        // raisonne donc sur la VARIATION, qui est insensible a ce decalage.
        const baisse = avant - apres;
        if (baisse > 0) {
          this.devantOptimiste = Math.max(0, this.devantOptimiste - baisse);
        } else {
          this.derriere += -baisse;
        }
        this.majEtape();
      },
      echange: (c, taille, cote) => {
        // 🔴 PAS SEULEMENT A NOTRE PRIX EXACT, et cette nuance decide de tout
        // en mode a blanc.
        //
        // Notre ordre hypothetique n est PAS au carnet. Si on ameliore — achat
        // a 0,50 quand le meilleur achat reel vaut 0,49 — les vendeurs
        // continuent de frapper 0,49, et une regle en `c === cents` ne verrait
        // JAMAIS un remplissage. Mesure du 02/12/2026 : en tete de file,
        // 0 part devant nous, zero remplissage en 5 minutes. La simulation
        // etait aveugle, pas le marche inactif.
        //
        // Or un echange a un prix que le taker a TRAVERSE nous aurait servis :
        // pour un achat a 0,50, une vente a 0,49 signifie que le taker est
        // descendu SOUS notre cotation — il nous aurait pris d abord. On
        // compte donc les echanges a `c <= cents` pour un achat, `c >= cents`
        // pour une vente. Un echange a 0,51 ne nous concerne pas : il y avait
        // un meilleur achat que le notre.
        //
        // ⚠️ C EST UNE REGLE OPTIMISTE, et il faut le savoir : elle suppose
        // que notre presence redirige le flux vers nous. Dans la realite,
        // se poser dans l ecart invite les autres a nous sur-encherir en
        // quelques millisecondes. Le taux de remplissage ainsi simule est donc
        // un MAJORANT.
        if (achat ? c > cents : c < cents) return;
        // Un achat au niveau `cents` est consomme par un taker qui VEND. Le
        // flux nomme la cote du taker : on ne retient que celle qui frappe
        // notre cote du carnet.
        const nousFrappe = achat ? cote !== 'BUY' : cote !== 'SELL';
        if (!nousFrappe) return;
        const consomme = Math.min(taille, this.devantPessimiste);
        this.devantPessimiste -= consomme;
        const reste = taille - consomme;
        if (reste > 0) this.servieEstimee = Math.min(this.notre, this.servieEstimee + reste);
        this.majEtape();
      },
    };
    this.detacher = carnet.ecouter(e);
  }

  private majEtape(): void {
    if (this.etape === 'ANNULE' || this.etape === 'SERVI') return;
    const servie = this.servieReelle ?? this.servieEstimee;
    if (servie >= this.notre) this.etape = 'SERVI';
    else if (servie > 0) this.etape = 'PARTIEL';
    else this.etape = 'EN_FILE';
  }

  /** La verite venue du canal `user`. Ecrase toute estimation. */
  confirmerRemplissage(parts: number): void {
    this.servieReelle = parts;
    this.majEtape();
  }

  annuler(): void {
    this.etape = 'ANNULE';
    this.fermer();
  }

  fermer(): void {
    this.detacher?.();
    this.detacher = null;
  }

  /**
   * Ce que la page affiche. `rang` est la part de la file devant nous en
   * pourcentage de son etat initial : 0 % = on est en tete.
   */
  vue(): Record<string, unknown> {
    const servie = this.servieReelle ?? this.servieEstimee;
    return {
      jeton: this.jeton,
      cote: this.achat ? 'ACHAT' : 'VENTE',
      prix: enPrix(this.cents),
      notreTaille: this.notre,
      devantAuDepart: this.devantAuDepart,
      devantMin: Math.round(this.devantOptimiste * 100) / 100,
      devantMax: Math.round(this.devantPessimiste * 100) / 100,
      derriere: Math.round(this.derriere * 100) / 100,
      servie,
      servieEstConfirmee: this.servieReelle !== null,
      etape: this.etape,
      depuisMs: Date.now() - this.creeA,
      // 🔴 `null` quand la file de depart etait vide : on etait en tete, et
      // diviser par zero afficherait NaN dans la page.
      avancementPct:
        this.devantAuDepart > 0
          ? Math.round((1 - this.devantPessimiste / this.devantAuDepart) * 100)
          : null,
    };
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// LE TENEUR DE CARNETS : un carnet par jeton, nourri par les trames du flux.

export class Carnets {
  private parJeton = new Map<string, CarnetJeton>();

  pour(jeton: string): CarnetJeton {
    let c = this.parJeton.get(jeton);
    if (!c) {
      c = new CarnetJeton(jeton);
      this.parJeton.set(jeton, c);
    }
    return c;
  }
  connu(jeton: string): CarnetJeton | undefined {
    return this.parJeton.get(jeton);
  }
  oublier(jeton: string): void {
    this.parJeton.delete(jeton);
  }
  get taille(): number {
    return this.parJeton.size;
  }

  /**
   * Avale une trame BRUTE du flux `market`. Rend les jetons touches, pour que
   * l appelant sache quoi recalculer — sans rien recalculer lui-meme.
   *
   * ⚠️ Les trames arrivent SEULES ou EN TABLEAU. Les deux formes existent sur
   * le meme socket ; n en gerer qu une perd des trames en silence.
   */
  avaler(brut: string, maintenant = Date.now()): string[] {
    if (brut === 'PONG' || brut === 'pong') return [];
    let corps: unknown;
    try {
      corps = JSON.parse(brut);
    } catch {
      return [];
    }
    const touches = new Set<string>();
    for (const item of Array.isArray(corps) ? corps : [corps]) {
      if (typeof item !== 'object' || item === null) continue;
      const o = item as Record<string, unknown>;
      const genre =
        (typeof o['event_type'] === 'string' && o['event_type']) ||
        (typeof o['type'] === 'string' && o['type']) ||
        '';

      if (genre === 'book') {
        const jeton = String(o['asset_id'] ?? '');
        if (!jeton) continue;
        this.pour(jeton).ancrer(o['bids'], o['asks'], maintenant);
        touches.add(jeton);
        continue;
      }

      if (genre === 'price_change' && Array.isArray(o['price_changes'])) {
        for (const c of o['price_changes'] as Record<string, unknown>[]) {
          const jeton = String(c['asset_id'] ?? '');
          if (!jeton) continue;
          const carnet = this.pour(jeton);
          // Un changement sur un carnet jamais ancre ne veut rien dire : on
          // construirait un carnet d un seul niveau et on le croirait complet.
          if (!carnet.ancre) continue;
          carnet.appliquer(c['price'], c['size'], String(c['side'] ?? '') === 'BUY', maintenant);
          carnet.verifierHaut(c['best_bid'], c['best_ask']);
          touches.add(jeton);
        }
        continue;
      }

      if (genre === 'last_trade_price') {
        const jeton = String(o['asset_id'] ?? '');
        if (!jeton) continue;
        this.pour(jeton).signalerEchange(o['price'], o['size'], String(o['side'] ?? ''), maintenant);
        touches.add(jeton);
      }
    }
    return [...touches];
  }
}

/**
 * La marge maker d un ensemble complet, en CENTS ENTIERS, depuis deux carnets.
 * `null` si l un des deux n est pas exploitable — ce qui doit empecher de
 * poster, pas valoir zero.
 *
 * 🔴 Elle est entiere par construction : les deux prix sont sur la grille du
 * tick (0,01), donc `100 − a − b` est un entier. Un « 1,5 cent » quelque part
 * signalerait un carnet corrompu.
 */
export function margeCents(yes: CarnetJeton, no: CarnetJeton, fraicheurMs = 1_500): number | null {
  if (!yes.exploitable(fraicheurMs) || !no.exploitable(fraicheurMs)) return null;
  const a = yes.meilleurAchat();
  const b = no.meilleurAchat();
  if (a === null || b === null) return null;
  return 100 - a - b;
}
