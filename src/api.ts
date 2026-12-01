// L API de CIAM Capital. Elle vit sur le VPS, derriere Cloudflare, et c est
// LE SEUL endroit ou vivent les secrets. Le front (dist/ sur Hostinger) n en
// contient aucun : il ne fait que consommer ces endpoints.
//
//   node src/api.ts
//
// 🔴 Cloudflare ne se met que devant le trafic ENTRANT. Le moteur de trading
// sort du VPS directement vers Polymarket : les 32 ms mesurees vers la place
// ne sont pas touchees par ce serveur.
//
// Aucune dependance : `node:http` suffit. Un framework ici serait une surface
// d attaque de plus sur la machine qui porte la cle.

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { timingSafeEqual, randomUUID } from 'node:crypto';
import { construire } from './etat.ts';

const PORT = Number(process.env.PORT_API ?? 8090);
/** Periode de recalcul de l etat. Les requetes lisent le cache, jamais Polymarket. */
const PERIODE_MS = Number(process.env.PERIODE_ETAT_MS ?? 20_000);
/** Au-dela, le cache est declare perime et l API le DIT au lieu de le cacher. */
const PEREMPTION_MS = Number(process.env.PEREMPTION_ETAT_MS ?? 120_000);
const JETON = process.env.API_JETON ?? '';
/** Origines autorisees a appeler l API depuis un navigateur, separees par une virgule. */
const ORIGINES = (process.env.API_ORIGINES ?? 'https://ciamcapital.org')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);
/** Plafond par IP et par minute. Le VPS est ratisse par des scanners. */
const PLAFOND_PAR_MIN = Number(process.env.API_PLAFOND ?? 120);

const L = (...a: unknown[]): void => console.log(new Date().toISOString(), ...a);

// ------------------------------------------------------------------ le cache
//
// On recalcule en FOND, jamais dans la requete : relever l etat prend plusieurs
// secondes (RPC + data-api + requete signee). Une API qui ferait ce travail a
// chaque appel s effondrerait au premier rafraichissement un peu insistant.
let cache: { etat: Record<string, unknown>; a: number } | null = null;
let dernierEchec: string | null = null;

async function rafraichir(): Promise<void> {
  try {
    const etat = await construire();
    cache = { etat, a: Date.now() };
    dernierEchec = null;
    const n = (etat['ennuis'] as string[] | undefined)?.length ?? 0;
    L(`etat recalcule — toutVa=${etat['toutVa']}${n ? ` (${n} ennui(s))` : ''}`);
  } catch (e) {
    dernierEchec = e instanceof Error ? e.message : String(e);
    L('recalcul en echec :', dernierEchec);
  }
}

/** L age du cache, en secondes. `null` s il n a jamais ete rempli. */
const ageS = (): number | null => (cache ? Math.round((Date.now() - cache.a) / 1000) : null);
const perime = (): boolean => !cache || Date.now() - cache.a > PEREMPTION_MS;

// ------------------------------------------------------------- les plafonds
const vus = new Map<string, { n: number; fenetre: number }>();
function tropDeRequetes(ip: string): boolean {
  const fenetre = Math.floor(Date.now() / 60_000);
  const v = vus.get(ip);
  if (!v || v.fenetre !== fenetre) {
    vus.set(ip, { n: 1, fenetre });
    return false;
  }
  v.n += 1;
  return v.n > PLAFOND_PAR_MIN;
}
// La table ne doit pas grossir indefiniment : un scanner change d IP sans cesse.
setInterval(() => {
  const fenetre = Math.floor(Date.now() / 60_000);
  for (const [ip, v] of vus) if (v.fenetre < fenetre - 1) vus.delete(ip);
}, 60_000).unref();

// ------------------------------------------------------------------- l auth
//
// 🔴 Comparaison en TEMPS CONSTANT. Un `===` sur un jeton fuit sa longueur et
// son prefixe par le temps de reponse ; c est la faille classique.
function jetonValide(fourni: string | undefined): boolean {
  if (!JETON || !fourni) return false;
  const a = Buffer.from(fourni);
  const b = Buffer.from(JETON);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function jetonDeLaRequete(req: IncomingMessage): string | undefined {
  const auth = req.headers['authorization'];
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) return auth.slice(7);
  const entete = req.headers['x-ciam-jeton'];
  if (typeof entete === 'string') return entete;
  // 🔴 Volontairement PAS de jeton en parametre d URL : il finirait dans les
  // journaux de nginx, dans ceux de Cloudflare, et dans l historique du
  // navigateur.
  return undefined;
}

/** L IP reelle derriere Cloudflare, puis nginx, puis rien. */
function ipDe(req: IncomingMessage): string {
  const cf = req.headers['cf-connecting-ip'];
  if (typeof cf === 'string' && cf) return cf;
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff) return xff.split(',')[0]!.trim();
  return req.socket.remoteAddress ?? 'inconnue';
}

// -------------------------------------------------------------------- CORS
function poserCors(req: IncomingMessage, res: ServerResponse): void {
  const origine = req.headers['origin'];
  // On ne renvoie JAMAIS `*` : l API porte des donnees de compte. Seule une
  // origine explicitement declaree est reflechie.
  if (typeof origine === 'string' && ORIGINES.includes(origine)) {
    res.setHeader('Access-Control-Allow-Origin', origine);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'authorization, x-ciam-jeton, content-type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Max-Age', '86400');
  }
}

function repondre(res: ServerResponse, code: number, corps: unknown): void {
  const texte = JSON.stringify(corps, null, 2);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  });
  res.end(texte);
}

// ----------------------------------------------------------------- les routes
const DEBUT = Date.now();

async function router(req: IncomingMessage, res: ServerResponse): Promise<void> {
  // 🔴 CORS EN PREMIER, dans le routeur meme. Pose dans un second ecouteur
  // `serveur.on('request')`, il s executait APRES celui de `createServer` :
  // la reponse etait deja partie, `setHeader` levait, et le serveur TOMBAIT
  // des la premiere requete d un navigateur. Mesure le 01/12/2026.
  poserCors(req, res);

  const chemin = new URL(req.url ?? '/', 'http://x').pathname.replace(/\/+$/, '') || '/';
  const ip = ipDe(req);

  if (req.method === 'OPTIONS') {
    res.writeHead(204).end();
    return;
  }
  if (req.method !== 'GET') {
    repondre(res, 405, { erreur: 'methode_non_autorisee' });
    return;
  }
  if (tropDeRequetes(ip)) {
    res.setHeader('retry-after', '60');
    repondre(res, 429, { erreur: 'trop_de_requetes', plafondParMinute: PLAFOND_PAR_MIN });
    return;
  }

  // --- PUBLIC : juste de quoi dire que le processus respire. Aucune donnee de
  //     compte, aucun chiffre d argent. C est ce que sonde Cloudflare.
  if (chemin === '/v1/sante') {
    const vivant = !perime();
    repondre(res, vivant ? 200 : 503, {
      vivant,
      versionApi: 1,
      depuisS: Math.round((Date.now() - DEBUT) / 1000),
      etatAgeS: ageS(),
      dernierEchec,
    });
    return;
  }

  // --- A PARTIR D ICI, tout exige le jeton.
  if (!jetonValide(jetonDeLaRequete(req))) {
    // On ne distingue pas « jeton absent » de « jeton faux » : les deux
    // rendent la meme chose, pour ne rien apprendre a qui tatonne.
    repondre(res, 401, { erreur: 'non_autorise' });
    return;
  }

  if (!cache) {
    repondre(res, 503, { erreur: 'etat_pas_encore_releve', dernierEchec });
    return;
  }

  // 🔴 Chaque reponse porte l age de l etat. Un front qui recoit des chiffres
  // sans savoir leur age les affiche comme s ils etaient vrais maintenant.
  const enveloppe = (donnees: unknown): Record<string, unknown> => ({
    horodatage: cache!.etat['horodatage'],
    ageS: ageS(),
    perime: perime(),
    donnees,
  });

  switch (chemin) {
    case '/v1/etat':
      repondre(res, 200, enveloppe(cache.etat));
      return;
    case '/v1/compte':
      repondre(res, 200, enveloppe({ compte: cache.etat['compte'], positions: cache.etat['positions'] }));
      return;
    case '/v1/marches':
      repondre(res, 200, enveloppe(cache.etat['marches']));
      return;
    case '/v1/portes':
      repondre(res, 200, enveloppe({ toutVa: cache.etat['toutVa'], portes: cache.etat['portes'], ennuis: cache.etat['ennuis'] }));
      return;
    case '/v1/strategie':
      repondre(res, 200, enveloppe(cache.etat['strategie']));
      return;
    case '/v1/collecteur':
      repondre(res, 200, enveloppe(cache.etat['collecteur']));
      return;
    default:
      repondre(res, 404, { erreur: 'route_inconnue' });
  }
}

// ------------------------------------------------------------------ demarrage
if (!JETON) {
  // 🔴 Refus de demarrer plutot que de servir le compte sans protection. Une
  // API qui demarre « en mode ouvert » quand sa config manque est exactement
  // la facon dont un solde devient public.
  console.error('API_JETON absent : refus de demarrer. Poser un jeton dans secrets.env.');
  process.exit(1);
}
if (JETON.length < 24) {
  console.error(`API_JETON trop court (${JETON.length} caracteres, 24 minimum).`);
  process.exit(1);
}

const serveur = createServer((req, res) => {
  const id = randomUUID().slice(0, 8);
  const t0 = Date.now();
  res.on('finish', () => L(`${id} ${req.method} ${req.url} -> ${res.statusCode} (${Date.now() - t0} ms)`));
  router(req, res).catch((e) => {
    L(`${id} erreur non rattrapee :`, e);
    if (!res.headersSent) repondre(res, 500, { erreur: 'interne' });
  });
});

serveur.listen(PORT, () => {
  L(`API sur le ${PORT}`);
  L(`origines autorisees : ${ORIGINES.join(', ') || '(aucune)'}`);
  L(`plafond : ${PLAFOND_PAR_MIN} requetes/min/IP`);
});

await rafraichir();
setInterval(() => void rafraichir(), PERIODE_MS);

const arreter = (signal: string): void => {
  L(`${signal} : fermeture.`);
  serveur.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5_000).unref();
};
process.on('SIGTERM', () => arreter('SIGTERM'));
process.on('SIGINT', () => arreter('SIGINT'));
