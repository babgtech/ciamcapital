// LA PORTE DE RISQUE. Une seule fonction decide s il est permis d engager de
// l argent, et elle est PURE : aucun reseau, aucune horloge, aucun etat cache.
//
// 🔴 POURQUOI ELLE EXISTE, ET C EST UN CONSTAT, PAS UNE PRECAUTION.
//
// Tir du 02/12/2026, 5 $ demandes au panel : ~5 ordres partis, ~20 $ engages,
// 4 positions ouvertes du MEME cote, aucune revente. Les trois causes etaient
// dans le moteur, et aucune n etait un plafond manquant « quelque part » :
//
//   1. LE PLAFOND N ETAIT PAS EN DOLLARS. `plafondPartsEnVol` vaut 100 PARTS.
//      A p = 0,50 ca autorise 50 $ — dix fois le montant demande. Le reglage
//      « montant par cycle » n etait donc borne que PAR CYCLE, jamais au total.
//   2. RIEN NE BORNAIT LE NOMBRE DE CYCLES. La boucle de decision fait
//      `for (const m of marchesSuivis) tenterTour(m)` : autant de cycles que
//      de marches suivis, chacun a `montantUsdc`. 4 marches = 4 × le montant.
//   3. LA PORTE ETAIT OUVERTE AVANT LA POSE, ET FERMEE APRES. `tenterTour`
//      verifie `tours.has(slug)` puis attend la signature et l aller-retour
//      vers la place (~35 a 85 ms) avant `tours.set`. `setInterval` relance
//      la boucle toutes les 250 ms SANS attendre la precedente : deux passes
//      pouvaient franchir la meme porte et poser deux achats sur le MEME
//      marche. Le verrou de `moteur.ts` ferme ca ; cette porte-ci ferme 1 et 2.
//
// Elle est pure pour une seule raison : elle doit pouvoir etre EPROUVEE sur
// les trois cas ci-dessus sans ouvrir de compte. Voir `sondes/epreuve-risque.mjs`.

/** Ce qu on veut engager, maintenant, sur un marche. */
export type Demande = {
  slug: string;
  /** Les dollars qui partiraient si l ordre etait servi en entier. */
  montantUsdc: number;
  /** Secondes avant la fin (ou la resolution) du marche. */
  resteS: number;
};

/** Ce que le moteur sait de CE marche. */
export type EtatMarche = {
  /** Un cycle vit deja ici. C est le bug des 4 positions. */
  cycleOuvert: boolean;
  /** Un cycle gagnant a ete boucle ici : on n y revient pas. */
  verrouille: boolean;
  /** Fin de la pause posee apres un cycle perdant, en ms epoch. `null` = aucune. */
  enPauseJusqua: number | null;
  /** Perte REALISEE sur ce marche aujourd hui, en USDC. Positive = on a perdu. */
  perteUsdc: number;
  /** Cycles clos en perte sur ce marche aujourd hui. */
  cyclesPerdants: number;
};

/** Ce que le moteur sait de l ENSEMBLE, tous marches confondus. */
export type EtatGlobal = {
  /** Cycles vivants, tous marches confondus. */
  cyclesOuverts: number;
  /**
   * 🔴 LES DOLLARS DEJA ENGAGES, et c est la mesure qui manquait. Elle compte
   * les ordres d achat VIVANTS (ils peuvent etre servis a tout instant) ET les
   * parts detenues non soldees. Un ordre non servi n est pas une position,
   * mais c est bien de l argent promis.
   */
  expositionUsdc: number;
  /** Perte realisee du jour, en USDC. Positive = on a perdu. */
  perteJourUsdc: number;
  maintenant: number;
};

/** Les seuls reglages dont la porte a besoin. */
export type LimitesRisque = {
  montantUsdc: number;
  expositionMaxUsdc: number;
  cyclesMax: number;
  echeanceSortieS: number;
  plafondPerteJourUsdc: number;
  plafondPerteMarcheUsdc: number;
  cyclesPerdantsMaxMarche: number;
};

export type Verdict =
  | { ok: true }
  | { ok: false; code: CodeRefus; pourquoi: string };

export type CodeRefus =
  | 'cycle_deja_ouvert'
  | 'marche_verrouille'
  | 'marche_en_pause'
  | 'cycles_max'
  | 'montant_par_cycle'
  | 'exposition_max'
  | 'perte_jour'
  | 'perte_marche'
  | 'cycles_perdants'
  | 'echeance'
  | 'montant_nul';

/**
 * La tolerance des comparaisons d argent : un demi-centime. Sans elle, un
 * montant calcule par `parts × prix` (10 × 0,50 rend 5.000000000000001 en
 * flottant) serait refuse contre un plafond de 5 $ pose a la main.
 */
const CENTIME = 0.0051;

const sou = (n: number): string => `${n.toFixed(2)} $`;

/**
 * Permis d engager, ou refus NOMME. Appelee AVANT chaque ordre d entree, et
 * nulle part ailleurs : c est le seul endroit du depot qui a le droit de dire
 * oui a de l argent neuf.
 *
 * L ordre des portes va du plus DUR au plus conjoncturel : un refus doit
 * nommer la vraie raison, pas la premiere rencontree. Un marche verrouille qui
 * serait aussi en pause doit se lire « verrouille ».
 */
export function porteRisque(
  d: Demande,
  m: EtatMarche,
  g: EtatGlobal,
  r: LimitesRisque,
): Verdict {
  // ─── les coupe-circuits : ils ferment TOUT, pas seulement ce marche
  if (r.plafondPerteJourUsdc >= 0 && g.perteJourUsdc >= r.plafondPerteJourUsdc) {
    return {
      ok: false,
      code: 'perte_jour',
      pourquoi: `perte du jour ${sou(g.perteJourUsdc)} au plafond de ${sou(r.plafondPerteJourUsdc)}`,
    };
  }

  // ─── ce marche-ci
  if (m.verrouille) {
    return { ok: false, code: 'marche_verrouille', pourquoi: 'un cycle gagnant y a deja ete boucle' };
  }
  if (m.cyclesPerdants >= r.cyclesPerdantsMaxMarche) {
    return {
      ok: false,
      code: 'cycles_perdants',
      pourquoi: `${m.cyclesPerdants} cycle(s) perdant(s) ici, plafond ${r.cyclesPerdantsMaxMarche}`,
    };
  }
  if (m.perteUsdc >= r.plafondPerteMarcheUsdc) {
    return {
      ok: false,
      code: 'perte_marche',
      pourquoi: `perte ${sou(m.perteUsdc)} sur ce marche, plafond ${sou(r.plafondPerteMarcheUsdc)}`,
    };
  }
  // 🔴 LA PORTE DES 4 POSITIONS. Un seul cycle par marche, toujours.
  if (m.cycleOuvert) {
    return { ok: false, code: 'cycle_deja_ouvert', pourquoi: 'un cycle vit deja sur ce marche' };
  }
  if (m.enPauseJusqua !== null && g.maintenant < m.enPauseJusqua) {
    const reste = Math.ceil((m.enPauseJusqua - g.maintenant) / 1000);
    return { ok: false, code: 'marche_en_pause', pourquoi: `pause apres un cycle perdant, ${reste} s restantes` };
  }
  if (d.resteS <= r.echeanceSortieS) {
    return {
      ok: false,
      code: 'echeance',
      pourquoi: `${d.resteS} s avant la fin, echeance de sortie a ${r.echeanceSortieS} s`,
    };
  }

  // ─── la taille
  if (!(d.montantUsdc > 0)) {
    return { ok: false, code: 'montant_nul', pourquoi: 'montant nul ou negatif' };
  }
  // 🔴 LE PLAFOND PAR CYCLE, EN DOLLARS. `montantUsdc <= 0` veut dire « la
  // taille vient des parts » : on ne peut alors pas borner en dollars ici, et
  // c est le plafond global ci-dessous qui porte seul la limite.
  if (r.montantUsdc > 0 && d.montantUsdc > r.montantUsdc + CENTIME) {
    return {
      ok: false,
      code: 'montant_par_cycle',
      pourquoi: `${sou(d.montantUsdc)} demandes pour un montant par cycle de ${sou(r.montantUsdc)}`,
    };
  }
  // 🔴 LE PLAFOND GLOBAL, EN DOLLARS. C est celui qui manquait : 4 cycles a
  // 5 $ passaient tous, chacun etant conforme a lui seul.
  if (g.expositionUsdc + d.montantUsdc > r.expositionMaxUsdc + CENTIME) {
    return {
      ok: false,
      code: 'exposition_max',
      pourquoi: `${sou(g.expositionUsdc)} deja engages + ${sou(d.montantUsdc)} depasseraient le plafond de ${sou(r.expositionMaxUsdc)}`,
    };
  }
  if (g.cyclesOuverts >= r.cyclesMax) {
    return {
      ok: false,
      code: 'cycles_max',
      pourquoi: `${g.cyclesOuverts} cycle(s) ouvert(s), plafond ${r.cyclesMax}`,
    };
  }

  return { ok: true };
}

/**
 * Ce que coutent `parts` a `prix`, arrondi au centime comme un releve.
 *
 * 🔴 C est la mesure qui manquait au RE-COTAGE, et c est la deuxieme cause du
 * « 5 $ devenu 10 $ ». `recoterSiBesoin` reposait `x.parts` — la taille
 * calculee au PREMIER prix — a un prix NEUF, et un re-cotage suit le contact
 * VERS LE HAUT : 10 parts decidees a 0,50 (5,00 $) reposees a 0,60 engagent
 * 6,00 $, puis 7,00 $, sans qu aucune porte ne soit franchie — la taille en
 * parts, elle, n avait pas change. Toute pose, ouverture comme re-cotage, doit
 * donc recalculer ses parts avec `partsPourMontant` et repasser par la porte.
 */
export function coutUsdc(parts: number, prix: number): number {
  return Math.round(parts * prix * 100) / 100;
}
