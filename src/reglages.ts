// Les REGLAGES : le contrat entre la page web et le moteur.
//
// Ce que ca resout. Le spread, la taille et l interrupteur se decident dans la
// page, pas dans le code : les changer ne doit demander ni redeploiement ni
// acces SSH. Un seul fichier JSON, ecrit par l API, lu par le moteur.
//
// 🔴 ECHOUER FERME. Si le fichier est absent, illisible, ou qu un champ est
// hors bornes, on ne retombe PAS sur « les valeurs par defaut en continuant » :
// le defaut porte `arme: false`, et une lecture en echec rend le defaut. Un
// moteur qui s arme sur un fichier qu il n a pas su lire est exactement la
// facon dont de l argent part sans decision.
//
// 🔴 ET LA MARGE EST TOUJOURS UN NOMBRE ENTIER DE CENTS. Le tick vaut 0,01 et
// les deux jambes sont sur cette grille : `1 − achatYES − achatNO` ne peut donc
// valoir que 0, 1, 2… cents. Un seuil a « 1,5 cent » n est pas un reglage fin,
// c est un seuil a 2 cents ecrit de travers — d ou les bornes entieres.

import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

/** Ou vit le fichier. L API l ecrit ; le moteur ne fait que le lire. */
export const CHEMIN_REGLAGES = process.env.CHEMIN_REGLAGES ?? '/app/reglages/reglages.json';

/**
 * Les deux strategies, et elles n ont PAS le meme risque. Le mode est un champ
 * a part entiere pour qu on ne puisse pas glisser de l une a l autre sans le
 * savoir.
 *
 * `ENSEMBLES`    — acheter YES ET NO en maker pour une somme < 1,00 $. Un
 *                  ensemble complet paie 1,00 $ a la resolution QUOI QU IL
 *                  ARRIVE : aucun risque directionnel. Le gain est GARANTI des
 *                  que les deux jambes sont servies.
 *
 * `ALLER_RETOUR` — acheter une jambe en maker, puis la REVENDRE `spreadCible`
 *                  plus haut, en maker aussi. 🔴 AUCUNE GARANTIE : si l achat
 *                  est servi et que la vente ne l est pas, on est LONG dans un
 *                  marche qui bouge de 26,5 cents la minute. C est du market
 *                  making classique, avec son risque de stock. La seule chose
 *                  qui borne la perte est `delaiCoupeMs`.
 *
 * `SEUIL_TENDANCE` — le meme aller-retour, mais l entree n est plus declenchee
 *                  par l ecart du carnet : elle attend que le PRIX TAKER (le
 *                  meilleur ask) atteigne `prixSeuilCents` dans la direction de
 *                  la tendance. On achete alors en maker UN TICK SOUS LE PRIX
 *                  TAKER — `best_ask − 1`, pas « au meilleur achat » — et on
 *                  revend a `prix_entree + spread`. Meme risque de stock que
 *                  l aller-retour, meme coupe dure.
 */
export type Mode = 'ENSEMBLES' | 'ALLER_RETOUR' | 'SEUIL_TENDANCE';
export const MODES: readonly Mode[] = ['ENSEMBLES', 'ALLER_RETOUR', 'SEUIL_TENDANCE'];

export type Reglages = {
  /** Voir `Mode`. Les deux strategies n ont pas le meme risque. */
  mode: Mode;
  /**
   * LA TAILLE EN DOLLARS. `0` = on s en remet a `taillePartsParJambe`.
   *
   * Quand il est > 0 il GAGNE : le moteur calcule `parts = montant / prix`.
   * Deux facons d exprimer la taille se contrediraient, donc l une l emporte,
   * et la page affiche les parts qui en decoulent pour qu il n y ait pas de
   * surprise.
   *
   * 🔴 La place refuse sous 5 parts : a p = 0,50 il faut donc au moins 2,50 $.
   * Un montant trop petit pour le prix du moment fait REFUSER le cycle, avec
   * la raison dite dans le journal — il ne pose pas « au plus proche ».
   */
  montantUsdc: number;
  /**
   * LE SPREAD VISE D UN ALLER-RETOUR, en cents : de combien on revend plus cher
   * qu on a achete. Le gain brut par part vaut exactement ce nombre, et les
   * frais sont NULS si les deux jambes sont maker.
   *
   * ⚠️ Mais il faut que ce prix de sortie reste ATTEIGNABLE : revendre 5 cents
   * plus haut dans un carnet dont l ecart achat/vente vaut 1 cent revient a se
   * poser 4 cents au-dessus du marche, ou personne ne vient.
   */
  spreadCibleCents: number;
  /**
   * 🔴 OUVRIR UN NOUVEAU CYCLE ALORS QU ON DETIENT DEJA DES PARTS ? Defaut
   * `false`, et c est une regle de Raoul (2 decembre 2026) : « quand un ordre
   * est execute il doit chercher a le closer avant de chercher un autre
   * cycle ».
   *
   * Elle est juste, et le code ne l appliquait qu a moitie : la sortie passait
   * bien avant l entree DANS LE MEME TOUR, mais rien n empechait d ouvrir un
   * cycle sur le marche B pendant qu une position etait nue sur le marche A.
   * On accumulait donc des positions a solder au lieu d en solder une.
   *
   * ⚠️ La regle porte sur l EXPOSITION, pas sur les cycles ouverts : une
   * cotation posee et non servie n est pas une position, et n a aucune raison
   * de bloquer. Ce qui bloque, c est de DETENIR des parts non revendues.
   */
  ouvrirSiExpose: boolean;
  /**
   * 🔴 LE RE-COTAGE : de combien de ticks notre prix peut DERIVER du contact
   * avant qu on annule et qu on repose au bon prix. `0` = jamais (le defaut
   * historique, et c est ce qui faisait echouer le bot).
   *
   * Pourquoi c est la piece qui manquait. Mesure du 02/12/2026 : « file
   * parcourue 0 % » sur 5 marches complets — pas UN echange a notre prix. Un
   * ordre pose une fois est LAISSE SUR PLACE des que le marche bouge, et le
   * sous-jacent bouge de 26,5 cents la minute. Il ne perd pas la file : il
   * sort du marche, et plus rien ne se traite a son prix.
   *
   * ⚠️ Mais re-coter COUTE la place dans la file : on repart au fond du niveau
   * neuf. Ca ne vaut donc le coup que si l on etait de toute facon loin d etre
   * servi — ce qui est precisement le cas a 600 parts de profondeur.
   */
  requoterSiDeriveTicks: number;
  /**
   * Delai minimal entre deux re-cotages du MEME ordre, en millisecondes.
   *
   * 🔴 C est un garde-fou de CADENCE, pas de confort. Un re-cotage = une
   * annulation + une pose. A 2 marches suivis et 2 000 ms de delai, ca fait
   * deja 60 ordres par minute — exactement le plafond dur du passeur. Baisser
   * ce delai ne rend pas le bot plus rapide : ca le fait buter sur son plafond
   * et manquer les vraies occasions.
   */
  requoterMiniMs: number;
  /**
   * 🔴 LA COUPE DURE, en millisecondes apres le remplissage de l achat. Au-dela,
   * la position est soldee EN CROISANT (frais takers), rentable ou pas. C est
   * la seule chose qui empeche un aller-retour de devenir un pari directionnel
   * porte jusqu a la resolution.
   */
  delaiCoupeMs: number;
  /**
   * LE SPREAD D ENTREE. On ne poste la paire que si la marge maker du moment
   * `1 − meilleurAchatYES − meilleurAchatNO` atteint ce seuil, en cents.
   * Mesure du 30/11/2026 : 1 cent en marche calme (75 % du temps en phase
   * finale), jusqu a 13 cents. Un seuil a 2 fait donc beaucoup moins de
   * cycles, mais chacun paie double.
   */
  margeMiniCents: number;
  /**
   * LE DECALAGE DE POSE, en ticks sous le meilleur achat. 0 = on rejoint la
   * file AU meilleur achat, derriere toute la profondeur deja presente.
   * 1 = un cent moins cher : on est servi plus rarement, mais la marge
   * s elargit d autant et on est devant la file du niveau d en dessous.
   */
  decalageTicks: number;
  /** Taille de CHAQUE jambe, en parts. Minimum de la place : 5. */
  taillePartsParJambe: number;
  /** Combien de marches 5 minutes travailler a la fois. 3 a 4 sont ouverts. */
  marchesSimultanes: number;
  /**
   * LA 2e JAMBE. `true` : quand une seule jambe est servie, on PREND la jambe
   * opposee tout de suite, si et seulement si l operation reste gagnante frais
   * takers compris. `false` : on attend en maker, et le risque de jambe reste.
   */
  completerEnTaker: boolean;
  /**
   * Gain NET minimal exige, en cents par paire, APRES les frais takers, pour
   * accepter de completer en prenant. A 0 on completerait a l equilibre, ce qui
   * ne paie pas le risque d execution.
   */
  margeCompletionCents: number;
  /**
   * Secondes avant la fin du marche ou l on cesse d ouvrir et ou toute jambe
   * seule est soldee, rentable ou pas. C est la seule chose qui empeche de
   * porter une jambe nue dans la resolution.
   */
  echeanceSortieS: number;
  /** Exposition simultanee maximale, en parts, toutes jambes et marches confondus. */
  plafondPartsEnVol: number;
  /**
   * 🔴 L EXPOSITION MAXIMALE EN DOLLARS, tous marches et toutes jambes
   * confondus. Le plafond qui manquait, et son absence a coute de l argent :
   * `plafondPartsEnVol` est en PARTS, et 100 parts a p = 0,50 valent 50 $. Avec
   * « 5 $ par cycle » au panel, le moteur pouvait donc engager 50 $ sans
   * franchir aucune porte. Tir du 02/12/2026 : ~20 $ engages pour 5 $ demandes.
   *
   * On y compte l argent ENGAGE : les ordres d achat VIVANTS — servis a tout
   * instant — ET les parts detenues non soldees.
   */
  expositionMaxUsdc: number;
  /**
   * 🔴 COMBIEN DE CYCLES VIVANTS AU PLUS, tous marches confondus. 1 = le bot se
   * concentre sur UN marche jusqu a la fin du cycle. Rien ne bornait ca : la
   * boucle de decision ouvrait un cycle PAR MARCHE SUIVI, chacun au montant
   * plein — c est le bug des 4 positions.
   */
  cyclesMax: number;
  /**
   * Nombre maximal de re-cotages de l ENTREE par cycle. Au-dela, on laisse
   * l ordre ou il est : poursuivre un contact qui fuit coute un aller-retour
   * par cent, et la place nous etrangle avant que ca paie.
   */
  recotationsMax: number;
  /** Pause sur CE marche apres un cycle perdant, en secondes, avant un nouvel essai. */
  decalagePauseS: number;
  /**
   * 🔴 LE SEUIL DU MODE `SEUIL_TENDANCE`, en cents, ET C EST UN PRIX TAKER.
   *
   * C est le MEILLEUR ASK : le prix que paierait quelqu un qui achete tout de
   * suite, celui qu on lit sur la page de Polymarket. Notre entree, elle, est
   * maker un tick EN DESSOUS. Seuil a 60 ⇒ quand le prix taker touche 0,60, on
   * pose un achat limite a 0,59 et on revend a 0,60 (spread 1).
   *
   * ⚠️ Ce n est donc PAS « le prix descend a 0,59 ». Confondre les deux fait
   * attendre un seuil qui n arrive jamais, ou entrer un cent trop haut.
   */
  prixSeuilCents: number;
  /**
   * Le prix TAKER au-dela duquel on ne poursuit plus l entree en la re-cotant.
   * Poursuivre un marche qui s envole, c est acheter de plus en plus cher un
   * aller-retour dont le gain reste `spreadCibleCents`.
   */
  prixMaxPoursuiteCents: number;
  /** Combien des derniers echanges servent a juger de la tendance. */
  fenetreTendance: number;
  /**
   * Part des echanges agressifs qu il faut dans un sens pour parler de
   * tendance, en %.
   *
   * 🔴 Pourquoi ce reglage existe : le flux est DESEQUILIBRE. Mesure du
   * 02/12/2026 sur 472 echanges reels : 388 achats agressifs contre 84 ventes,
   * soit 82 % d achats en marche ordinaire. Un seuil a « plus de 50 % » serait
   * donc atteint presque tout le temps et ne dirait rien du tout.
   */
  tendanceMiniPct: number;
  /** Perte realisee par marche, en USDC, au-dela de laquelle ce marche est abandonne. */
  plafondPerteMarcheUsdc: number;
  /** Cycles perdants sur un meme marche au-dela desquels on l abandonne. */
  cyclesPerdantsMaxMarche: number;
  /** Coupe-circuit : perte realisee du jour, en USDC, au-dela de laquelle on desarme. */
  plafondPerteJourUsdc: number;
  /**
   * 🔴 L INTERRUPTEUR. `false` = A BLANC : tout est calcule, decide et
   * journalise, et RIEN n est poste. C est le seul defaut acceptable.
   */
  arme: boolean;
};

/** Metadonnees d ecriture. Jamais fournies par l appelant. */
export type ReglagesEcrits = Reglages & { version: 1; modifieA: string };

/**
 * 🔴 `arme: false`. Ce defaut sert aussi de valeur de repli quand le fichier
 * est illisible : il doit donc etre inoffensif, pas « raisonnable ».
 */
export const DEFAUTS: Reglages = {
  // Le mode sans risque directionnel par defaut.
  mode: 'ENSEMBLES',
  montantUsdc: 0,
  spreadCibleCents: 2,
  // 🔴 1 tick de derive : on repose des que le contact a bouge d un cent.
  // C est le reglage qui fait la difference entre un ordre qui travaille et
  // un ordre abandonne — voir le commentaire du champ.
  ouvrirSiExpose: false,
  requoterSiDeriveTicks: 1,
  requoterMiniMs: 3_000,
  delaiCoupeMs: 10_000,
  margeMiniCents: 2,
  decalageTicks: 0,
  taillePartsParJambe: 5,
  marchesSimultanes: 2,
  completerEnTaker: true,
  margeCompletionCents: 0.5,
  echeanceSortieS: 45,
  plafondPartsEnVol: 100,
  // 🔴 LES DEFAUTS DE RISQUE SONT ETROITS, et c est voulu : ils servent aussi
  // de repli quand le fichier est illisible. Un repli « raisonnable » large
  // est exactement ce qui laisse partir 20 $ pour 5 $ demandes.
  expositionMaxUsdc: 5,
  cyclesMax: 1,
  recotationsMax: 20,
  decalagePauseS: 10,
  prixSeuilCents: 60,
  prixMaxPoursuiteCents: 70,
  fenetreTendance: 20,
  // 85 % : au-dessus des 82 % d achats mesures en marche ordinaire. Voir le
  // champ `tendanceMiniPct`.
  tendanceMiniPct: 85,
  plafondPerteMarcheUsdc: 2,
  cyclesPerdantsMaxMarche: 2,
  plafondPerteJourUsdc: 20,
  arme: false,
};

type Borne = {
  min: number;
  max: number;
  /** Entier obligatoire : voir l en-tete sur la grille du tick. */
  entier: boolean;
  pourquoi: string;
};

/**
 * Les bornes, avec leur RAISON. Un champ hors bornes est refuse en nommant
 * cette raison : une validation qui rend « invalide » sans dire pourquoi fait
 * tatonner la personne devant l ecran.
 */
export const BORNES: Record<string, Borne> = {
  montantUsdc: { min: 0, max: 1_000, entier: false, pourquoi: '0 = on utilise la taille en parts ; sinon le moteur calcule parts = montant / prix, et la place refuse sous 5 parts (2,50 $ a p = 0,50)' },
  requoterSiDeriveTicks: { min: 0, max: 5, entier: true, pourquoi: '0 = on ne repose jamais (l ordre est laisse sur place et ne se traite plus) ; 1 = on suit le contact au cent' },
  requoterMiniMs: { min: 500, max: 60_000, entier: true, pourquoi: 'un re-cotage = une annulation + une pose ; a 2 marches et 2 000 ms on atteint deja le plafond de 60 ordres/min du passeur' },
  spreadCibleCents: { min: 1, max: 50, entier: true, pourquoi: 'de combien on revend plus cher, en cents entiers (le tick vaut 0,01) ; au-dela de l ecart du carnet on se pose la ou personne ne vient' },
  delaiCoupeMs: { min: 500, max: 120_000, entier: true, pourquoi: 'la coupe doit arriver AVANT que le marche ait bouge : 26,5 cents la minute mesure, soit 0,44 cent par seconde' },
  margeMiniCents: { min: 1, max: 50, entier: true, pourquoi: 'la marge est un nombre entier de cents (tick = 0,01) ; sous 1 cent il n y a rien a prendre' },
  // 🔴 Le NEGATIF est autorise, et c est le levier central. Positif = on pose
  // sous le meilleur achat : marge plus large, servi plus rarement. Negatif =
  // on AMELIORE le meilleur achat, donc on passe en TETE DE FILE (priorite
  // prix-puis-temps), mais ca coute `2 × |valeur|` cents de marge — un cent par
  // jambe. Mesure du 02/12/2026 : a decalage 0 et 5 parts, on n est quasiment
  // JAMAIS servi, la profondeur devant nous etant de 72 paires en mediane.
  decalageTicks: { min: -5, max: 10, entier: true, pourquoi: 'positif = sous le marche (jamais servi au-dela de 10) ; negatif = on ameliore et on paie 2 cents de marge par tick' },
  taillePartsParJambe: { min: 5, max: 5_000, entier: true, pourquoi: 'la place refuse sous 5 parts ; au-dela de 5 000 on depasse la profondeur mesuree (mediane 72 paires)' },
  marchesSimultanes: { min: 1, max: 4, entier: true, pourquoi: '3 a 4 marches 5 minutes sont ouverts a la fois, jamais plus' },
  margeCompletionCents: { min: 0, max: 20, entier: false, pourquoi: 'exprime en cents par paire, nets de frais takers' },
  echeanceSortieS: { min: 5, max: 280, entier: true, pourquoi: 'le marche dure 300 s ; une echeance au-dela ne se declencherait jamais' },
  plafondPartsEnVol: { min: 5, max: 50_000, entier: true, pourquoi: 'au moins une jambe, et un plafond qui existe vraiment' },
  // 🔴 `min: 1` et pas 0, ET C EST DELIBERE. La page envoie `Number(champ)`,
  // qui vaut 0 quand le champ est ABSENT du formulaire : un plafond a 0 serait
  // donc le signe d un panel plus vieux que le moteur. Avec min 1, ce cas est
  // REFUSE bruyamment au lieu de bloquer tout en silence.
  expositionMaxUsdc: { min: 1, max: 10_000, entier: false, pourquoi: 'l argent engage au total, ordres vivants compris ; c est le plafond qui manquait quand 5 $ demandes en ont engage 20' },
  cyclesMax: { min: 1, max: 4, entier: true, pourquoi: '1 = on se concentre sur un marche a la fois ; chaque cycle supplementaire multiplie le montant par cycle' },
  recotationsMax: { min: 0, max: 200, entier: true, pourquoi: 'un re-cotage = une annulation + une pose ; 0 = on ne poursuit jamais le contact' },
  decalagePauseS: { min: 0, max: 300, entier: true, pourquoi: 'pause sur le marche apres un cycle perdant ; 0 = on reessaie tout de suite' },
  prixSeuilCents: { min: 2, max: 99, entier: true, pourquoi: 'le prix TAKER (meilleur ask) qui declenche le cycle ; notre achat se pose un tick EN DESSOUS' },
  prixMaxPoursuiteCents: { min: 2, max: 99, entier: true, pourquoi: 'au-dela de ce prix taker on ne poursuit plus l entree : le gain reste le spread, le prix d achat monte' },
  fenetreTendance: { min: 3, max: 200, entier: true, pourquoi: 'nombre des derniers echanges qui jugent la tendance ; sous 3 c est du bruit' },
  tendanceMiniPct: { min: 51, max: 100, entier: false, pourquoi: '82 % des echanges sont des achats agressifs en marche ordinaire (mesure du 02/12/2026) : un seuil sous ca ne dit rien' },
  plafondPerteMarcheUsdc: { min: 0.1, max: 10_000, entier: false, pourquoi: 'au-dela, ce marche est abandonne pour la journee' },
  cyclesPerdantsMaxMarche: { min: 1, max: 20, entier: true, pourquoi: 'un marche qui nous prend N cycles de suite ne nous convient pas' },
  plafondPerteJourUsdc: { min: 0, max: 10_000, entier: false, pourquoi: 'coupe-circuit en USDC ; 0 desarme a la premiere perte' },
};

export type Verdict = { ok: true; reglages: Reglages } | { ok: false; refus: string[] };

/**
 * Valide un objet venu du reseau. N accepte QUE les champs connus : un corps
 * qui en porte d autres est refuse, pas nettoye en silence — sinon une faute de
 * frappe sur `arme` partirait a blanc sans que personne ne le voie.
 */
export function valider(brut: unknown): Verdict {
  const refus: string[] = [];
  if (typeof brut !== 'object' || brut === null || Array.isArray(brut)) {
    return { ok: false, refus: ['le corps doit etre un objet JSON'] };
  }
  const o = brut as Record<string, unknown>;

  const attendus = new Set([...Object.keys(DEFAUTS)]);
  for (const clef of Object.keys(o)) {
    // `version` et `modifieA` sont ecrits par le serveur : on les tolere en
    // entree (la page renvoie l objet qu elle a recu) mais on les ignore.
    if (clef === 'version' || clef === 'modifieA') continue;
    if (!attendus.has(clef)) refus.push(`champ inconnu : ${clef}`);
  }

  const sortie = { ...DEFAUTS };

  for (const [clef, borne] of Object.entries(BORNES)) {
    const v = o[clef];
    if (v === undefined) {
      refus.push(`champ manquant : ${clef}`);
      continue;
    }
    const n = typeof v === 'number' ? v : Number(v);
    if (!Number.isFinite(n)) {
      refus.push(`${clef} : nombre attendu, recu ${JSON.stringify(v)}`);
      continue;
    }
    if (borne.entier && !Number.isInteger(n)) {
      refus.push(`${clef} : entier attendu (${borne.pourquoi})`);
      continue;
    }
    if (n < borne.min || n > borne.max) {
      refus.push(`${clef} : hors bornes [${borne.min} ; ${borne.max}] — ${borne.pourquoi}`);
      continue;
    }
    (sortie as unknown as Record<string, number>)[clef] = n;
  }

  for (const clef of ['completerEnTaker', 'ouvrirSiExpose', 'arme'] as const) {
    const v = o[clef];
    if (typeof v !== 'boolean') {
      refus.push(`${clef} : booleen attendu, recu ${JSON.stringify(v)}`);
      continue;
    }
    sortie[clef] = v;
  }

  // 🔴 LE MODE est le seul champ qui n est ni nombre ni booleen, et le seul
  // dont une valeur inconnue changerait la STRATEGIE. On l accepte donc par
  // liste blanche, jamais par transtypage : un `mode: "autre"` qui passerait
  // ferait tomber le moteur dans une branche par defaut sans que personne
  // n ait choisi laquelle.
  {
    const v = o['mode'];
    if (typeof v !== 'string' || !MODES.includes(v as Mode)) {
      refus.push(`mode : attendu l une de ${MODES.join(' | ')}, recu ${JSON.stringify(v)}`);
    } else {
      sortie.mode = v as Mode;
    }
  }

  // ---------------------------------------------------- coherences croisees
  //
  // Chaque champ peut etre valide seul et l ensemble incoherent. Ces regles
  // sont celles qui, prises a l envers, feraient perdre de l argent en silence.

  // 🔴 Le plafond depend du MODE : un ensemble complet engage DEUX jambes,
  // un aller-retour une seule. Exiger deux jambes en aller-retour bloquerait
  // des reglages parfaitement valides.
  const jambesParCycle = sortie.mode === 'ENSEMBLES' ? 2 : 1;
  const exige = sortie.taillePartsParJambe * jambesParCycle;
  if (sortie.montantUsdc === 0 && sortie.plafondPartsEnVol < exige) {
    refus.push(
      `plafondPartsEnVol (${sortie.plafondPartsEnVol}) doit valoir au moins ${jambesParCycle} jambe(s) ` +
        `soit ${exige} parts en mode ${sortie.mode}, sinon rien ne peut s ouvrir`,
    );
  }
  if (!sortie.completerEnTaker && sortie.margeCompletionCents > 0) {
    refus.push('margeCompletionCents ne veut rien dire quand completerEnTaker est false : le mettre a 0');
  }

  // ⚠️ En aller-retour, la coupe doit pouvoir arriver AVANT la fin du marche.
  // Si le delai depasse l echeance, c est l echeance qui soldera — et le
  // reglage affiche mentirait sur ce qui va se passer.
  // 🔴 `SEUIL_TENDANCE` porte EXACTEMENT le meme risque de stock que
  // l aller-retour — c est le meme cycle, avec un autre declencheur d entree.
  // Oublier ce mode ici laisserait passer une coupe qui n arrive jamais.
  if (sortie.mode !== 'ENSEMBLES' && sortie.delaiCoupeMs / 1000 > sortie.echeanceSortieS) {
    refus.push(
      `delaiCoupeMs (${sortie.delaiCoupeMs} ms) depasse echeanceSortieS (${sortie.echeanceSortieS} s) : ` +
        `c est l echeance qui couperait, et ce reglage-ci n aurait aucun effet`,
    );
  }

  // 🔴 LES PLAFONDS D ARGENT DOIVENT ETRE COHERENTS ENTRE EUX, sinon le panel
  // MENT sur ce qui va se passer. C est exactement ce qui s est produit le
  // 02/12/2026 : « 5 $ par cycle » etait vrai, et le moteur en a engage 20 —
  // parce que rien ne disait combien de cycles pouvaient vivre ensemble.
  if (sortie.montantUsdc > 0) {
    if (sortie.montantUsdc > sortie.expositionMaxUsdc) {
      refus.push(
        `montantUsdc (${sortie.montantUsdc} $) depasse expositionMaxUsdc (${sortie.expositionMaxUsdc} $) : ` +
          `aucun cycle ne pourrait s ouvrir`,
      );
    } else if (sortie.cyclesMax * sortie.montantUsdc > sortie.expositionMaxUsdc) {
      const tiennent = Math.floor(sortie.expositionMaxUsdc / sortie.montantUsdc);
      refus.push(
        `cyclesMax (${sortie.cyclesMax}) × montantUsdc (${sortie.montantUsdc} $) = ` +
          `${(sortie.cyclesMax * sortie.montantUsdc).toFixed(2)} $ au-dela de expositionMaxUsdc ` +
          `(${sortie.expositionMaxUsdc} $) : le panel promettrait ${sortie.cyclesMax} cycles quand ` +
          `${tiennent} seulement peuvent s ouvrir. Poser cyclesMax a ${tiennent}, ou monter le plafond.`,
      );
    }
  }
  // ─────────────────────────────────────────────── le mode SEUIL_TENDANCE
  if (sortie.mode === 'SEUIL_TENDANCE') {
    if (sortie.prixMaxPoursuiteCents < sortie.prixSeuilCents) {
      refus.push(
        `prixMaxPoursuiteCents (${sortie.prixMaxPoursuiteCents}) est SOUS prixSeuilCents ` +
          `(${sortie.prixSeuilCents}) : le cycle serait au-dela du plafond de poursuite des sa ` +
          `premiere seconde, donc jamais re-cote`,
      );
    }
    // L entree est un tick SOUS le seuil, et la vente un spread au-dessus
    // d elle : les deux doivent tenir sur la grille 1–99.
    const entree = sortie.prixSeuilCents - 1;
    const sortiePrix = entree + sortie.spreadCibleCents;
    if (entree < 1 || sortiePrix > 99) {
      refus.push(
        `avec prixSeuilCents ${sortie.prixSeuilCents} et un spread de ${sortie.spreadCibleCents}c, ` +
          `on acheterait a ${entree} et revendrait a ${sortiePrix} — hors de la grille 1–99`,
      );
    }
  }

  // Le plafond par marche doit pouvoir mordre AVANT le coupe-circuit du jour,
  // sinon il est decoratif : c est le jour qui aurait tout arrete d abord.
  if (sortie.plafondPerteJourUsdc > 0 && sortie.plafondPerteMarcheUsdc > sortie.plafondPerteJourUsdc) {
    refus.push(
      `plafondPerteMarcheUsdc (${sortie.plafondPerteMarcheUsdc} $) depasse plafondPerteJourUsdc ` +
        `(${sortie.plafondPerteJourUsdc} $) : le coupe-circuit du jour arriverait d abord, et ` +
        `l abandon de marche ne se declencherait jamais`,
    );
  }

  return refus.length ? { ok: false, refus } : { ok: true, reglages: sortie };
}

/**
 * Lit les reglages. Rend TOUJOURS un objet exploitable, et dit si c est le
 * fichier ou le repli : l appelant doit pouvoir refuser de s armer sur un repli.
 */
export async function lire(chemin = CHEMIN_REGLAGES): Promise<{ reglages: Reglages; source: 'fichier' | 'defaut'; ennui: string | null; modifieA: string | null }> {
  let texte: string;
  try {
    texte = await readFile(chemin, 'utf8');
  } catch (e) {
    const code = (e as { code?: string }).code;
    return {
      reglages: DEFAUTS,
      source: 'defaut',
      // Un fichier absent n est pas une panne : c est l etat de depart.
      ennui: code === 'ENOENT' ? null : `lecture de ${chemin} : ${e instanceof Error ? e.message : String(e)}`,
      modifieA: null,
    };
  }
  let brut: unknown;
  try {
    brut = JSON.parse(texte);
  } catch (e) {
    return { reglages: DEFAUTS, source: 'defaut', ennui: `JSON illisible : ${e instanceof Error ? e.message : String(e)}`, modifieA: null };
  }
  const v = valider(brut);
  if (!v.ok) {
    // 🔴 On NE corrige PAS un fichier invalide pour continuer. Le repli est
    // desarme, et l ennui est publie jusque dans la page.
    return { reglages: DEFAUTS, source: 'defaut', ennui: `reglages refuses : ${v.refus.join(' ; ')}`, modifieA: null };
  }
  const modifieA = typeof (brut as Record<string, unknown>)['modifieA'] === 'string' ? String((brut as Record<string, unknown>)['modifieA']) : null;
  return { reglages: v.reglages, source: 'fichier', ennui: null, modifieA };
}

/**
 * Ecrit les reglages. Ecriture ATOMIQUE : sans le rename, le moteur peut lire
 * un JSON a moitie ecrit — et comme une lecture en echec desarme, il
 * s arreterait une fois sur vingt sans raison visible.
 */
export async function ecrire(reglages: Reglages, chemin = CHEMIN_REGLAGES): Promise<ReglagesEcrits> {
  const complet: ReglagesEcrits = { version: 1, modifieA: new Date().toISOString(), ...reglages };
  await mkdir(dirname(chemin), { recursive: true });
  const provisoire = `${chemin}.tmp`;
  await writeFile(provisoire, JSON.stringify(complet, null, 2), 'utf8');
  await rename(provisoire, chemin);
  return complet;
}

// ----------------------------------------------------------- les economies
//
// Les deux seules formules du moteur. Elles vivent ici, avec les reglages,
// parce qu elles decident d engager de l argent et doivent etre lisibles d un
// seul endroit.

/**
 * Le FRAIS TAKER par part, mesure le 01/12/2026 sur la doc officielle :
 * `frais = taux × p × (1 − p)`, taux = 0,05 sur les BTC up/down 5 et 15 min.
 * Maximal a p = 0,50 : 0,0125, soit 1,25 cent la part. Le maker ne paie RIEN.
 */
export const TAUX_TAKER_BTC5M = 0.05;
export function fraisTakerParPart(prix: number): number {
  return TAUX_TAKER_BTC5M * prix * (1 - prix);
}

/**
 * Gain net par paire si, detenant une jambe payee `prixPaye`, on PREND la
 * jambe opposee a `prixOppose` (son meilleur ask).
 *
 * 🔴 Il ne depend PAS de la marge qu on visait a l entree, mais du prix auquel
 * la jambe opposee se laisse prendre MAINTENANT. C est la correction qui
 * compte : « la marge etait de 2 cents donc completer paie » est faux si le
 * carnet a bouge entre-temps.
 */
export function gainNetCompletionTaker(prixPaye: number, prixOppose: number): number {
  return 1 - prixPaye - prixOppose - fraisTakerParPart(prixOppose);
}

/**
 * Perte par part si on SOLDE une jambe seule en la revendant au marche
 * (`meilleurAchat` du cote qu on detient). Positive = on perd.
 * Rendue positive pour qu une comparaison « couper ou completer » se lise.
 */
export function perteSortieTaker(prixPaye: number, meilleurAchat: number): number {
  return prixPaye - meilleurAchat + fraisTakerParPart(meilleurAchat);
}

/**
 * Combien de parts pour un montant donne, a un prix donne.
 *
 * 🔴 On tronque VERS LE BAS : arrondir au-dessus ferait depenser plus que le
 * montant demande, et « je mets 10 $ » doit vouloir dire au plus 10 $.
 *
 * Rend `null` si le montant ne suffit pas aux 5 parts minimales de la place —
 * l appelant doit alors REFUSER et le dire, pas poser « au plus proche ».
 */
export function partsPourMontant(montantUsdc: number, prix: number, tailleMini = 5): number | null {
  if (!(montantUsdc > 0) || !(prix > 0)) return null;
  const parts = Math.floor(montantUsdc / prix);
  return parts >= tailleMini ? parts : null;
}

/**
 * Le gain brut d un aller-retour entierement maker, par part : exactement le
 * spread. Les frais sont NULS des deux cotes (« Makers are never charged fees »,
 * doc officielle, verifie le 01/12/2026).
 *
 * ⚠️ C est un gain BRUT au sens ou il suppose les DEUX jambes servies. La
 * probabilite de la seconde est precisement ce que rien ne garantit.
 */
export function gainAllerRetourMaker(spreadCents: number): number {
  return spreadCents / 100;
}

/**
 * Ce que coute une sortie EN CROISANT depuis un achat a `prixPaye`, par part,
 * quand le meilleur achat du moment vaut `meilleurAchat`. Positif = on perd.
 * C est la formule de la COUPE d un aller-retour — la meme que
 * `perteSortieTaker`, nommee pour ce que le moteur en fait.
 */
export const coutCoupeAllerRetour = perteSortieTaker;
