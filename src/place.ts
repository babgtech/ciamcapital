// La place : adresses, constantes MESUREES, et la decouverte des marches 5 minutes.
// Tout ici est en lecture seule. Aucune cle.

export const GAMMA = 'https://gamma-api.polymarket.com';
export const CLOB = 'https://clob.polymarket.com';
export const WSS = 'wss://ws-subscriptions-clob.polymarket.com/ws/market';

/** Constantes mesurees le 30/11/2026 sur les marches `btc-updown-5m-*`. */
export const MESURE = {
  /** Pas de prix. Le cent est l'unite : rien de plus fin. */
  tick: 0.01,
  /** Taille minimale d'un ordre, en parts. */
  tailleMini: 5,
  /** Duree d'un marche, en secondes. Les bornes sont alignees sur ce pas. */
  pas: 300,
  /** Les ordres sont encore acceptes apres la fin nominale (observe ~70 s). */
  graceApresFinS: 70,
  /** Recompenses de liquidite : ecart max au milieu, en cents, et taille mini. */
  recompenses: { ecartMaxCents: 4.5, tailleMini: 50 },
} as const;

export type Niveau = { prix: number; taille: number };
export type Carnet = { achats: Niveau[]; ventes: Niveau[] };

export type Marche = {
  slug: string;
  question: string;
  conditionId: string;
  /** Jeton YES (« Up ») puis jeton NO (« Down »). */
  jetons: [string, string];
  /**
   * 🔴 LES NOMS DES DEUX COTES, TELS QUE LA PLACE LES DONNE — `["Up","Down"]`
   * sur les BTC up/down. Ils ne sont PAS decoratifs.
   *
   * Avant, le moteur appelait `jetons[0]` « YES » et `jetons[1]` « NO » en dur,
   * sur la foi du commentaire ci-dessus. L ordre est bien celui-la (mesure du
   * 02/12/2026 sur trois marches a venir : `outcomes: ["Up","Down"]` les trois
   * fois), mais RIEN ne le verifiait. Or c est sur ce mot qu on lit le journal :
   * si la place inversait l ordre un jour, le bot travaillerait Down en ecrivant
   * « YES ». La DECISION n en depend pas — on prend le jeton qui monte, quel que
   * soit son nom — mais la LECTURE si, et un pilote qui lit le mauvais cote
   * desarme au mauvais moment.
   */
  etiquettes: [string, string];
  /** Horodatage unix de la fin du marche. */
  fin: number;
  accepteOrdres: boolean;
  tick: number;
  tailleMini: number;
};

async function jget(url: string): Promise<unknown> {
  const r = await fetch(url, { headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error(`${r.status} sur ${url}`);
  return r.json();
}

/** L'heure de la place, pas celle de la machine : c'est elle qui aligne les bornes. */
export async function heureDeLaPlace(): Promise<number> {
  const t = await jget(`${CLOB}/time`);
  const n = Number(t);
  if (!Number.isFinite(n)) throw new Error(`/time a rendu ${JSON.stringify(t)}`);
  return n;
}

/** La borne de fin du i-eme marche a venir (i = 1 : le prochain a se terminer). */
export function borne(maintenant: number, i: number): number {
  return (Math.floor(maintenant / MESURE.pas) + i) * MESURE.pas;
}

/**
 * Le slug est DETERMINISTE : `btc-updown-5m-<fin unix>`.
 * On vise donc le marche directement — la recherche `public-search` rend des marches perimes.
 */
export function slugDe(fin: number): string {
  return `btc-updown-5m-${fin}`;
}

type EventGamma = { slug?: string; markets?: MarcheGamma[] };
type MarcheGamma = {
  question?: string;
  conditionId?: string;
  clobTokenIds?: string;
  /** 🔴 `"[\"Up\", \"Down\"]"` — une chaine JSON, dans le MEME ordre que `clobTokenIds`. */
  outcomes?: string;
  acceptingOrders?: boolean;
  orderPriceMinTickSize?: number;
  orderMinSize?: number;
};

/**
 * Les noms des deux cotes. On les prend de la place, et on retombe sur
 * `Up`/`Down` si le champ manque — en le DISANT, parce qu un repli muet ici
 * referait exactement le defaut qu on corrige : un nom suppose.
 */
function etiquettesDe(brut: string | undefined, slug: string): [string, string] {
  if (brut !== undefined) {
    try {
      const o = JSON.parse(brut);
      if (Array.isArray(o) && typeof o[0] === 'string' && typeof o[1] === 'string') {
        return [o[0].trim(), o[1].trim()];
      }
    } catch {
      /* on tombe sur le repli */
    }
  }
  console.log(`${new Date().toISOString()} [place] ⚠️ ${slug} ne publie pas d \`outcomes\` lisible — on nomme les cotes Up/Down par defaut, ce qui PEUT etre faux`);
  return ['Up', 'Down'];
}

/** Lit un marche 5 minutes par sa borne de fin. `null` s'il n'existe pas encore. */
export async function marcheALaBorne(fin: number): Promise<Marche | null> {
  const slug = slugDe(fin);
  let corps: unknown;
  try {
    corps = await jget(`${GAMMA}/events?slug=${slug}`);
  } catch {
    return null;
  }
  const ev = (Array.isArray(corps) ? corps[0] : null) as EventGamma | null;
  const m = ev?.markets?.[0];
  if (!m?.clobTokenIds || !m.conditionId) return null;

  let jetons: unknown;
  try {
    jetons = JSON.parse(m.clobTokenIds);
  } catch {
    return null;
  }
  if (!Array.isArray(jetons) || typeof jetons[0] !== 'string' || typeof jetons[1] !== 'string') return null;

  return {
    slug,
    question: m.question ?? slug,
    conditionId: m.conditionId,
    jetons: [jetons[0], jetons[1]],
    etiquettes: etiquettesDe(m.outcomes, slug),
    fin,
    accepteOrdres: m.acceptingOrders === true,
    tick: m.orderPriceMinTickSize ?? MESURE.tick,
    tailleMini: m.orderMinSize ?? MESURE.tailleMini,
  };
}

/**
 * Les `combien` prochains marches 5 minutes ouverts aux ordres.
 *
 * `resteMiniS` : secondes de vie MINIMALES exigees. Defaut 0 = on prend tout ce
 * qui accepte des ordres, meme un marche deja fini.
 *
 * 🔴 ET CE DEFAUT EST UN PIEGE POUR QUI VEUT TRAVAILLER. Mesure du 02/12/2026 :
 * un marche accepte encore des ordres **296 secondes apres sa fin nominale**
 * (la note precedente disait ~70 s, puis 102 s — c est au moins 296). Avec
 * `combien: 2` et `resteMiniS: 0`, les deux creneaux du moteur partaient donc
 * sur un marche FINI DEPUIS 5 MINUTES et un autre a 4 SECONDES de la fin, tous
 * deux sous son echeance de sortie, donc tous deux ecartes a juste titre. Le
 * moteur ne voyait jamais un marche vivant : il ne posait rien, et AUCUNE
 * erreur ne l expliquait. C est la pire forme de panne.
 *
 * ⚠️ Le collecteur garde le defaut a 0, et c est voulu : il OBSERVE, et un
 * marche en fin de vie est justement celui dont les trames valent le plus.
 */
export async function marchesAVenir(combien: number, resteMiniS = 0): Promise<Marche[]> {
  const maintenant = await heureDeLaPlace();
  const trouves: Marche[] = [];
  // On balaye plus loin que `combien` : les premieres bornes sont souvent des
  // marches morts ou mourants qu on vient d ecarter.
  for (let i = 0; i <= combien + 6 && trouves.length < combien; i++) {
    const fin = borne(maintenant, i);
    if (fin - maintenant < resteMiniS) continue;
    const m = await marcheALaBorne(fin);
    if (m?.accepteOrdres) trouves.push(m);
  }
  return trouves;
}

/**
 * La marge d'un ensemble complet : ce qu'on encaisse par paire si les DEUX jambes
 * maker sont servies. Positive = la paire coute moins de 1,00 $ pour un dollar garanti.
 * Mesure du 30/11/2026 : +0,0100 a +0,0200, positive 20 fois sur 20.
 */
export function margeMaker(achatYes: number | null, achatNo: number | null): number | null {
  if (achatYes === null || achatNo === null) return null;
  return 1 - (achatYes + achatNo);
}

/** Le meme calcul cote taker (prendre les deux ventes). Mesure : NEGATIF, -0,0105 en moyenne. */
export function margeTaker(venteYes: number | null, venteNo: number | null): number | null {
  if (venteYes === null || venteNo === null) return null;
  return 1 - (venteYes + venteNo);
}

/** Combien de paires pour viser un gain donne, a une marge donnee. */
export function pairesPour(gainVise: number, marge: number): number | null {
  if (!(marge > 0)) return null;
  return Math.ceil(gainVise / marge);
}
