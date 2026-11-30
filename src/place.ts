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
  acceptingOrders?: boolean;
  orderPriceMinTickSize?: number;
  orderMinSize?: number;
};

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
    fin,
    accepteOrdres: m.acceptingOrders === true,
    tick: m.orderPriceMinTickSize ?? MESURE.tick,
    tailleMini: m.orderMinSize ?? MESURE.tailleMini,
  };
}

/** Les `combien` prochains marches 5 minutes ouverts aux ordres. */
export async function marchesAVenir(combien: number): Promise<Marche[]> {
  const maintenant = await heureDeLaPlace();
  const trouves: Marche[] = [];
  for (let i = 0; i <= combien + 2 && trouves.length < combien; i++) {
    const m = await marcheALaBorne(borne(maintenant, i));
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
