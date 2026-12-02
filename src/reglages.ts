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

export type Reglages = {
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
  margeMiniCents: 2,
  decalageTicks: 0,
  taillePartsParJambe: 5,
  marchesSimultanes: 2,
  completerEnTaker: true,
  margeCompletionCents: 0.5,
  echeanceSortieS: 45,
  plafondPartsEnVol: 100,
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

  for (const clef of ['completerEnTaker', 'arme'] as const) {
    const v = o[clef];
    if (typeof v !== 'boolean') {
      refus.push(`${clef} : booleen attendu, recu ${JSON.stringify(v)}`);
      continue;
    }
    sortie[clef] = v;
  }

  // ---------------------------------------------------- coherences croisees
  //
  // Chaque champ peut etre valide seul et l ensemble incoherent. Ces regles
  // sont celles qui, prises a l envers, feraient perdre de l argent en silence.

  if (sortie.plafondPartsEnVol < sortie.taillePartsParJambe * 2) {
    refus.push(
      `plafondPartsEnVol (${sortie.plafondPartsEnVol}) doit valoir au moins DEUX jambes ` +
        `(${sortie.taillePartsParJambe * 2}) : un ensemble complet en demande deux, sinon rien ne peut s ouvrir`,
    );
  }
  if (!sortie.completerEnTaker && sortie.margeCompletionCents > 0) {
    refus.push('margeCompletionCents ne veut rien dire quand completerEnTaker est false : le mettre a 0');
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
