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
import { readFile } from 'node:fs/promises';
import { timingSafeEqual, randomUUID } from 'node:crypto';
import { construire } from './etat.ts';
import { lire as lireReglages, ecrire as ecrireReglages, valider, BORNES, DEFAUTS } from './reglages.ts';

const PORT = Number(process.env.PORT_API ?? 8090);
/**
 * 🔴 L INTERFACE D ECOUTE. Defaut `0.0.0.0` parce qu en conteneur c est
 * necessaire (compose publie le port en loopback cote hote, voir le
 * docker-compose). En LOCAL on pose `HOTE_API=127.0.0.1`, sinon le tableau de
 * bord — solde, positions, interrupteur — serait servi a tout le reseau local.
 */
const HOTE_API = process.env.HOTE_API ?? '0.0.0.0';
/**
 * 🔴 MODE LOCAL : l API sert AUSSI la page, pour qu un poste n ait besoin ni de
 * nginx ni d Hostinger. Deux conditions, et les deux sont exigees :
 *   - `SERVIR_WEB=1` demande explicitement ;
 *   - l ecoute est sur la BOUCLE LOCALE.
 * La seconde n est pas une precaution de confort : servir ce tableau de bord
 * sur une interface publique le donnerait a qui scanne le reseau, sans
 * nginx devant pour en limiter l acces.
 */
const SERVIR_WEB = process.env.SERVIR_WEB === '1' && (HOTE_API === '127.0.0.1' || HOTE_API === 'localhost');
const DOSSIER_WEB = new URL('../web/', import.meta.url);
/** Le moteur, en loopback. C est lui qui porte le flux live et l etat vivant. */
const MOTEUR = process.env.MOTEUR_URL ?? 'http://moteur:8093';
/**
 * 🔴 Plafond de taille d un corps POST. Sans lui, une requete peut faire
 * grossir la memoire du processus qui porte la cle maitresse jusqu a l OOM.
 * Les reglages tiennent en 400 octets ; 8 ko est dix fois trop genereux.
 */
const CORPS_MAX = 8_192;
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

/**
 * Lit un corps JSON, borne a `CORPS_MAX`. Rend `{ ok: false }` plutot que de
 * lever : un corps malforme est une reponse 400, pas une trace de pile.
 *
 * 🔴 On coupe la connexion des que le plafond est franchi, au lieu de lire
 * jusqu au bout puis de refuser : lire 100 Mo pour les jeter les a quand meme
 * fait entrer en memoire.
 */
async function corpsJson(req: IncomingMessage): Promise<{ ok: true; valeur: unknown } | { ok: false; raison: string }> {
  let total = 0;
  const morceaux: Buffer[] = [];
  try {
    for await (const m of req) {
      const b = m as Buffer;
      total += b.length;
      if (total > CORPS_MAX) {
        req.destroy();
        return { ok: false, raison: `corps au-dela de ${CORPS_MAX} octets` };
      }
      morceaux.push(b);
    }
  } catch (e) {
    return { ok: false, raison: `lecture interrompue : ${e instanceof Error ? e.message : String(e)}` };
  }
  if (total === 0) return { ok: false, raison: 'corps vide' };
  try {
    return { ok: true, valeur: JSON.parse(Buffer.concat(morceaux).toString('utf8')) };
  } catch (e) {
    return { ok: false, raison: `JSON illisible : ${e instanceof Error ? e.message : String(e)}` };
  }
}

/** Interroge le moteur en loopback. Rend `null` s il ne repond pas. */
async function moteurJson(chemin: string): Promise<unknown | null> {
  try {
    const r = await fetch(`${MOTEUR}${chemin}`, { signal: AbortSignal.timeout(4_000) });
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  }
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
  // 🔴 Le POST est ouvert ROUTE PAR ROUTE, jamais en bloc. Cette API porte la
  // cle maitresse et l interrupteur d un bot : la liste ci-dessous est la
  // surface d ecriture TOTALE, et elle doit pouvoir se lire d un coup d oeil.
  const POST_AUTORISE = new Set(['/v1/reglages', '/v1/armer']);
  if (req.method === 'POST' && !POST_AUTORISE.has(chemin)) {
    repondre(res, 405, { erreur: 'methode_non_autorisee', ecritureAutoriseeSur: [...POST_AUTORISE] });
    return;
  }
  if (req.method !== 'GET' && req.method !== 'POST') {
    repondre(res, 405, { erreur: 'methode_non_autorisee' });
    return;
  }
  if (tropDeRequetes(ip)) {
    res.setHeader('retry-after', '60');
    repondre(res, 429, { erreur: 'trop_de_requetes', plafondParMinute: PLAFOND_PAR_MIN });
    return;
  }

  // ═══════════════════════════════════════════════════════════════════════
  // MODE LOCAL : on sert la page. Uniquement si `SERVIR_WEB` ET boucle locale.
  //
  // 🔴 Avant le controle du jeton, et c est voulu : une page qu il faut
  // authentifier pour la TELECHARGER ne peut pas afficher son propre
  // formulaire de jeton. Ce qu on sert ici ne contient AUCUN secret — c est
  // l `index.html` du depot et une configuration generee sans jeton dedans.
  if (SERVIR_WEB && req.method === 'GET' && (chemin === '/' || chemin === '/index.html')) {
    try {
      const page = await readFile(new URL('index.html', DOSSIER_WEB), 'utf8');
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-cache, must-revalidate',
        'x-robots-tag': 'noindex, nofollow, noarchive',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
      }).end(page);
    } catch (e) {
      repondre(res, 500, { erreur: 'page_illisible', detail: e instanceof Error ? e.message : String(e) });
    }
    return;
  }

  // 🔴 La configuration est GENEREE, pas lue dans `web/config.js`. Celui du
  // depot decrit les relais NGINX du VPS (`flux`, `reglages`…) ; en local on
  // parle a l API directement, donc avec le prefixe `v1/`. Servir le fichier
  // du depot ferait appeler des chemins qui n existent pas ici, et la page ne
  // dirait que « flux injoignable ». Generer evite d avoir une TROISIEME copie
  // de ces chemins qui derive.
  if (SERVIR_WEB && req.method === 'GET' && chemin === '/config.js') {
    const config = `// Genere par src/api.ts en MODE LOCAL. Ne pas editer.
`
      + `// Aucun secret ici : le jeton est saisi dans la page et garde dans ce navigateur.
`
      + `window.CIAM = {
`
      + `  api: '',
`
      + `  chemin: 'v1/etat',
`
      + `  cheminFlux: 'v1/flux',
`
      + `  cheminReglages: 'v1/reglages',
`
      + `  cheminArmer: 'v1/armer',
`
      + `  jetonRequis: true,
`
      + `  ou: 'local',
`
      + `};
`;
    res.writeHead(200, {
      'content-type': 'application/javascript; charset=utf-8',
      'cache-control': 'no-cache, must-revalidate',
      'x-content-type-options': 'nosniff',
    }).end(config);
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

  // ═══════════════════════════════════════════════════════════════════════
  // LE VIVANT. Ces routes ne passent PAS par le cache de 20 s : elles parlent
  // au moteur. Un tableau de bord qui montre un bot en train de poser des
  // ordres avec 20 secondes de retard est un tableau de bord qui ment.
  // ═══════════════════════════════════════════════════════════════════════

  // --- LE FLUX LIVE. On RELAIE les octets du moteur, sans les relire.
  //
  // 🔴 On ne reserialise RIEN. Un relais qui reparserait le SSE pour le
  // reemettre pourrait couper une trame au milieu ; un tuyau d octets ne peut
  // pas. `fetch` rend un ReadableStream web, qu on recopie tel quel.
  if (chemin === '/v1/flux') {
    let amont: Response;
    try {
      amont = await fetch(`${MOTEUR}/flux`, { headers: { accept: 'text/event-stream' } });
    } catch (e) {
      repondre(res, 503, { erreur: 'moteur_injoignable', detail: e instanceof Error ? e.message : String(e) });
      return;
    }
    if (!amont.ok || !amont.body) {
      repondre(res, 503, { erreur: 'moteur_sans_flux', statut: amont.status });
      return;
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      // 🔴 Sans ca, nginx bufferise et la page ne recoit rien avant plusieurs
      // kilo-octets : un flux « live » qui arriverait par paquets.
      'x-accel-buffering': 'no',
    });
    const lecteur = amont.body.getReader();
    // Si le navigateur s en va, on lache l amont : sinon le moteur garde un
    // abonne fantome par rechargement de page.
    let coupe = false;
    res.on('close', () => {
      coupe = true;
      void lecteur.cancel().catch(() => undefined);
    });
    try {
      for (;;) {
        const { done, value } = await lecteur.read();
        if (done || coupe) break;
        if (!res.write(value)) {
          // Contre-pression : on attend que la socket se vide plutot que de
          // laisser le tampon grossir sans limite.
          await new Promise<void>((r) => res.once('drain', () => r()));
        }
      }
    } catch {
      /* amont coupe : on ferme proprement */
    }
    res.end();
    return;
  }

  // --- L ETAT VIVANT DU MOTEUR, en un coup, pour une page qui se charge.
  if (chemin === '/v1/moteur') {
    const e = await moteurJson('/etat');
    if (e === null) {
      repondre(res, 503, { erreur: 'moteur_injoignable' });
      return;
    }
    repondre(res, 200, { horodatage: new Date().toISOString(), donnees: e });
    return;
  }

  // --- LES REGLAGES. Le seul canal de la page vers le moteur, et c est voulu :
  //     un fichier, ecrit atomiquement, relu par le moteur chaque seconde. Il
  //     survit a un redemarrage, et « qui a arme, et quand » y est lisible.
  if (chemin === '/v1/reglages') {
    if (req.method === 'GET') {
      const r = await lireReglages();
      // On publie les BORNES avec leur raison : la page construit son
      // formulaire depuis la verite du serveur au lieu de la dupliquer — deux
      // copies de bornes divergent toujours.
      repondre(res, 200, { donnees: { reglages: r.reglages, source: r.source, modifieA: r.modifieA, ennui: r.ennui, bornes: BORNES, defauts: DEFAUTS } });
      return;
    }
    const corps = await corpsJson(req);
    if (!corps.ok) {
      repondre(res, 400, { erreur: 'corps_invalide', detail: corps.raison });
      return;
    }
    const v = valider(corps.valeur);
    if (!v.ok) {
      // 🔴 On rend les refus EN TOUTES LETTRES, avec la raison de chaque
      // borne. Un 400 muet fait tatonner la personne devant l ecran.
      repondre(res, 400, { erreur: 'reglages_refuses', refus: v.refus });
      return;
    }
    try {
      const ecrit = await ecrireReglages(v.reglages);
      L(`reglages ecrits par ${ip} — arme=${ecrit.arme} seuil=${ecrit.margeMiniCents}c decalage=${ecrit.decalageTicks} taille=${ecrit.taillePartsParJambe}`);
      repondre(res, 200, { donnees: ecrit, note: 'le moteur les relit dans la seconde' });
    } catch (e) {
      repondre(res, 500, { erreur: 'ecriture_impossible', detail: e instanceof Error ? e.message : String(e) });
    }
    return;
  }

  // --- L INTERRUPTEUR. Un raccourci sur le seul champ `arme`, pour que la
  //     page n ait pas a renvoyer tout l objet juste pour eteindre.
  if (chemin === '/v1/armer') {
    const corps = await corpsJson(req);
    if (!corps.ok) {
      repondre(res, 400, { erreur: 'corps_invalide', detail: corps.raison });
      return;
    }
    const demande = (corps.valeur ?? {}) as Record<string, unknown>;
    if (typeof demande['arme'] !== 'boolean') {
      repondre(res, 400, { erreur: 'corps_invalide', detail: 'attendu { "arme": true } ou { "arme": false }' });
      return;
    }
    const actuel = await lireReglages();
    // 🔴 ARMER SUR DES REGLAGES QU ON N A PAS SU LIRE EST REFUSE. Sinon on
    // armerait sur les defauts — une taille et un seuil que personne n a
    // choisis. Desarmer, en revanche, est TOUJOURS permis : le bouton d arret
    // ne doit jamais dependre de l etat d un fichier.
    if (demande['arme'] === true && actuel.source !== 'fichier') {
      repondre(res, 409, {
        erreur: 'reglages_absents',
        detail: `impossible d armer : les reglages n ont pas ete lus (${actuel.ennui ?? 'fichier absent'}). Les enregistrer d abord.`,
      });
      return;
    }
    try {
      const ecrit = await ecrireReglages({ ...actuel.reglages, arme: demande['arme'] });
      L(`🔴 ${ecrit.arme ? 'ARME' : 'DESARME'} par ${ip}`);
      repondre(res, 200, { donnees: ecrit, note: ecrit.arme ? 'le moteur s arme dans la seconde' : 'le moteur retire toutes ses cotations' });
    } catch (e) {
      repondre(res, 500, { erreur: 'ecriture_impossible', detail: e instanceof Error ? e.message : String(e) });
    }
    return;
  }

  // ═══════════════════════════════════════════════════════════════════════
  // A PARTIR D ICI : les routes du CACHE lent (solde, PnL de la place,
  // portes). Elles coutent plusieurs secondes a recalculer, d ou le cache.
  // ═══════════════════════════════════════════════════════════════════════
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

serveur.listen(PORT, HOTE_API, () => {
  L(`API sur le ${PORT}`);
  L(`origines autorisees : ${ORIGINES.join(', ') || '(aucune)'}`);
  L(`plafond : ${PLAFOND_PAR_MIN} requetes/min/IP`);
  if (SERVIR_WEB) {
    L(`MODE LOCAL — ouvre http://127.0.0.1:${PORT}/ dans ton navigateur.`);
    L(`La page demandera un jeton : c est la valeur de API_JETON de ton .env.`);
  } else if (process.env.SERVIR_WEB === '1') {
    // 🔴 Demande refusee, et on le DIT : sinon il ouvrirait l URL et verrait
    // un 404 sans comprendre que c est la liaison reseau qui l interdit.
    L(`⚠️ SERVIR_WEB=1 IGNORE : l ecoute est sur ${HOTE_API}, pas sur la boucle locale.`);
    L(`   Poser HOTE_API=127.0.0.1 pour servir la page.`);
  }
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
