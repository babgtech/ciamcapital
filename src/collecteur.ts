// Collecteur continu des marches BTC 5 minutes. LECTURE SEULE, aucune cle.
//
// Ce qu il resout : `enregistreur.ts` enregistre le flux BRUT, ce qui vaut
// 15 Go/jour et remplit le disque du VPS en 5 jours. Le collecteur garde la
// meme matiere sous deux formes, et seulement elles :
//
//   donnees/agregat/<jour>.jsonl       une ligne par marche et par minute.
//                                      Minuscule. GARDE POUR TOUJOURS.
//   donnees/trames/<jour>T<h>.jsonl.gz les deltas de haut de carnet et les
//                                      echanges, compactes et gzippes,
//                                      tournes a l heure, purges apres
//                                      RETENTION_JOURS. C est CE fichier que
//                                      le simulateur de file rejouera.
//
// Et il expose /sante en HTTP : c est ce que le smoke-test de la CI interroge.
//
//   node src/collecteur.ts

import { createWriteStream, type WriteStream } from 'node:fs';
import { appendFile, mkdir, readdir, stat, unlink } from 'node:fs/promises';
import { createGzip, type Gzip } from 'node:zlib';
import { createServer } from 'node:http';
import { WSS, marchesAVenir, margeMaker, margeTaker, type Marche } from './place.ts';

const PORT_SANTE = Number(process.env.PORT_SANTE ?? 8091);
/** Surchargeable UNIQUEMENT pour eprouver la branche morte de /sante. */
const FLUX = process.env.WSS_URL ?? WSS;
const RETENTION_JOURS = Number(process.env.RETENTION_JOURS ?? 14);
/**
 * 🔴 Periode d ecriture d un INSTANTANE de carnet complet, par jeton.
 *
 * Ce fichier annoncait servir au simulateur de file, et il ne le pouvait PAS :
 * seuls les deltas `C` et les echanges `E` y etaient ecrits, jamais un
 * instantane. Un rejeu partait donc d un carnet INCONNU — un niveau qui ne
 * bouge jamais n apparait jamais dans un delta — et toute profondeur calculee
 * de la etait fausse sans qu aucune porte puisse le voir. (Trouve le
 * 02/12/2026 en relisant un fichier reel : 19 887 `C`, 104 `E`, 8 `J`, et
 * ZERO instantane.)
 *
 * ⚠️ Et on ne les ecrit pas tous : le flux en envoie un toutes les 0,2 s par
 * jeton (mesure), soit ~1,2 ko × 5/s × 8 jetons = 4 Go/jour de brut pour une
 * matiere que les deltas portent deja. Un toutes les 10 s suffit a S ANCRER ;
 * les `C` font le reste, et ils sont ABSOLUS (mesure du 02/12/2026 : 418
 * confrontations, 16 niveaux faux en lecture absolue contre 10 754 en delta).
 */
const INSTANTANE_S = Number(process.env.INSTANTANE_S ?? 10);
const RACINE = new URL(`${process.env.DOSSIER_DONNEES ?? '../donnees'}/`, import.meta.url);
const DOSSIER_AGREGAT = new URL('agregat/', RACINE);
const DOSSIER_TRAMES = new URL('trames/', RACINE);

/** Combien de marches suivre a la fois. 3 a 4 sont toujours ouverts. */
const MARCHES_SUIVIS = 4;

const chemin = (u: URL): string => u.pathname.replace(/^\/([A-Za-z]:)/, '$1');

// --------------------------------------------------------------- etat vivant

type Cote = 'YES' | 'NO';
type Jeton = { marche: Marche; cote: Cote; index: number };

/** Un seau d une minute, pour un marche. */
type Seau = {
  slug: string;
  minute: number;
  /** Nombre d observations de la marge (une par seconde ou presque). */
  vues: number;
  margeSomme: number;
  margeMin: number;
  margeMax: number;
  /** Combien de fois la marge valait exactement n cents. Clef = cents entiers. */
  histogramme: Record<string, number>;
  /** Profondeur au meilleur achat, pour la jambe la plus mince des deux. */
  profondeurSomme: number;
  profondeurVues: number;
  profondeurMin: number;
  /** Echanges vus, et frais reellement appliques. */
  echanges: number;
  notionnel: number;
  fraisBps: Record<string, number>;
};

const etat = {
  demarre: Date.now(),
  derniereTrame: 0,
  trames: 0,
  echanges: 0,
  lignesAgregat: 0,
  octetsTrames: 0,
  reconnexions: 0,
  marches: [] as string[],
  derniereErreur: null as string | null,
};

/** Haut de carnet courant, par jeton. */
const carnet = new Map<string, { achat: number | null; vente: number | null; tailleAchat: number }>();
/** Seaux de la minute en cours, par slug. */
const seaux = new Map<string, Seau>();

// -------------------------------------------------------- ecriture des trames

let fluxBrut: { gz: Gzip; fichier: WriteStream; heure: string } | null = null;
/** Index des jetons dans le fichier courant : le fichier se declare lui-meme. */
let indexJetons = new Map<string, number>();
let prochainIndex = 0;
/**
 * Quand on a ecrit le dernier instantane de chaque jeton. Remise a zero a
 * l ouverture d un fichier : chaque fichier doit porter sa propre ancre, sinon
 * il n est pas rejouable seul — ce qui est toute la raison de l index `J`.
 */
let dernierInstantane = new Map<string, number>();

const heureCourante = (): string => new Date().toISOString().slice(0, 13).replace(/:/g, '-');

async function ouvrirFluxSiBesoin(): Promise<void> {
  const h = heureCourante();
  if (fluxBrut?.heure === h) return;
  if (fluxBrut) {
    fluxBrut.gz.end();
    fluxBrut = null;
  }
  // Nouveau fichier, donc nouvel index ET nouvelle ancre : chaque fichier se
  // rejoue seul. Sans la remise a zero des instantanes, le premier quart
  // d heure d un fichier n aurait aucune ancre et ne serait pas rejouable.
  indexJetons = new Map();
  prochainIndex = 0;
  dernierInstantane = new Map();
  const u = new URL(`${h}.jsonl.gz`, DOSSIER_TRAMES);
  const fichier = createWriteStream(chemin(u), { flags: 'a' });
  const gz = createGzip();
  gz.pipe(fichier);
  fluxBrut = { gz, fichier, heure: h };
  // 🔴 `ciam/2` : le schema a CHANGE (le genre `B` apparait). Un rejeu ecrit
  // pour `ciam/1` doit pouvoir refuser un fichier qu il ne sait pas lire, au
  // lieu d ignorer les ancres et de rendre des profondeurs fausses.
  ecrireTrame({
    schema: 'ciam/2',
    note: 'J=jeton declare, B=instantane de carnet (ancre), C=changement de carnet (taille TOTALE du niveau), E=echange',
    instantaneS: INSTANTANE_S,
    t: Date.now(),
  });
}

function ecrireTrame(o: unknown): void {
  if (!fluxBrut) return;
  const ligne = JSON.stringify(o) + '\n';
  etat.octetsTrames += ligne.length;
  fluxBrut.gz.write(ligne);
}

/** Donne l index compact d un jeton, en le declarant au fichier la premiere fois. */
function indexDe(jetonId: string, j: Jeton | undefined): number {
  const deja = indexJetons.get(jetonId);
  if (deja !== undefined) return deja;
  const i = prochainIndex++;
  indexJetons.set(jetonId, i);
  ecrireTrame({ J: i, jeton: jetonId, slug: j?.marche.slug ?? null, cote: j?.cote ?? null, fin: j?.marche.fin ?? null });
  return i;
}

// ------------------------------------------------------------- les agregats

function seauDe(slug: string, minute: number): Seau {
  const existant = seaux.get(slug);
  if (existant && existant.minute === minute) return existant;
  if (existant) void verserSeau(existant);
  const neuf: Seau = {
    slug,
    minute,
    vues: 0,
    margeSomme: 0,
    margeMin: Number.POSITIVE_INFINITY,
    margeMax: Number.NEGATIVE_INFINITY,
    histogramme: {},
    profondeurSomme: 0,
    profondeurVues: 0,
    profondeurMin: Number.POSITIVE_INFINITY,
    echanges: 0,
    notionnel: 0,
    fraisBps: {},
  };
  seaux.set(slug, neuf);
  return neuf;
}

async function verserSeau(s: Seau): Promise<void> {
  // Un seau sans observation de marge n apprend rien : on ne l ecrit pas.
  if (s.vues === 0 && s.echanges === 0) return;
  const ligne = {
    minute: new Date(s.minute * 60_000).toISOString(),
    slug: s.slug,
    vues: s.vues,
    margeMoy: s.vues ? Number((s.margeSomme / s.vues).toFixed(5)) : null,
    margeMin: s.vues ? Number(s.margeMin.toFixed(5)) : null,
    margeMax: s.vues ? Number(s.margeMax.toFixed(5)) : null,
    histogrammeCents: s.histogramme,
    profondeurMoy: s.profondeurVues ? Number((s.profondeurSomme / s.profondeurVues).toFixed(1)) : null,
    profondeurMin: s.profondeurVues ? s.profondeurMin : null,
    echanges: s.echanges,
    notionnel: Number(s.notionnel.toFixed(2)),
    fraisBps: s.fraisBps,
  };
  const jour = ligne.minute.slice(0, 10);
  await appendFile(chemin(new URL(`${jour}.jsonl`, DOSSIER_AGREGAT)), JSON.stringify(ligne) + '\n', 'utf8');
  etat.lignesAgregat += 1;
}

/** Echantillonne la marge de chaque marche suivi, une fois par seconde. */
function echantillonner(jetons: Map<string, Jeton>, marches: Marche[]): void {
  const minute = Math.floor(Date.now() / 60_000);
  for (const m of marches) {
    const y = carnet.get(m.jetons[0]);
    const n = carnet.get(m.jetons[1]);
    const marge = margeMaker(y?.achat ?? null, n?.achat ?? null);
    if (marge === null) continue;
    const s = seauDe(m.slug, minute);
    s.vues += 1;
    s.margeSomme += marge;
    if (marge < s.margeMin) s.margeMin = marge;
    if (marge > s.margeMax) s.margeMax = marge;
    const cents = Math.round(marge * 100);
    s.histogramme[String(cents)] = (s.histogramme[String(cents)] ?? 0) + 1;
    // La profondeur qui compte est celle de la jambe la plus MINCE : c est elle
    // qui limite la taille d un ensemble complet.
    if (y && n) {
      const mince = Math.min(y.tailleAchat, n.tailleAchat);
      if (Number.isFinite(mince) && mince > 0) {
        s.profondeurSomme += mince;
        s.profondeurVues += 1;
        if (mince < s.profondeurMin) s.profondeurMin = mince;
      }
    }
  }
  void jetons;
}

// --------------------------------------------------------------- le flux WSS

let ws: WebSocket | null = null;
let jetonsSuivis = new Map<string, Jeton>();
let marchesSuivis: Marche[] = [];

function traiterTrame(brut: string): void {
  etat.trames += 1;
  etat.derniereTrame = Date.now();
  if (brut === 'PONG' || brut === 'pong') return;
  let corps: unknown;
  try {
    corps = JSON.parse(brut);
  } catch {
    return;
  }
  for (const item of Array.isArray(corps) ? corps : [corps]) {
    if (typeof item !== 'object' || item === null) continue;
    const o = item as Record<string, unknown>;
    const genre = (typeof o['event_type'] === 'string' && o['event_type']) || (typeof o['type'] === 'string' && o['type']) || '';

    if (genre === 'price_change' && Array.isArray(o['price_changes'])) {
      for (const c of o['price_changes'] as Record<string, unknown>[]) {
        const jetonId = String(c['asset_id'] ?? '');
        if (!jetonId) continue;
        const j = jetonsSuivis.get(jetonId);
        const bb = Number(c['best_bid']);
        const ba = Number(c['best_ask']);
        const prix = Number(c['price']);
        const taille = Number(c['size']);
        const sens = String(c['side'] ?? '');
        const actuel = carnet.get(jetonId) ?? { achat: null, vente: null, tailleAchat: 0 };
        carnet.set(jetonId, {
          achat: Number.isFinite(bb) ? bb : actuel.achat,
          vente: Number.isFinite(ba) ? ba : actuel.vente,
          // La taille ne concerne le meilleur achat que si c est ce niveau-la.
          tailleAchat: Number.isFinite(prix) && Number.isFinite(bb) && prix === bb && Number.isFinite(taille) ? taille : actuel.tailleAchat,
        });
        ecrireTrame({ C: indexDe(jetonId, j), t: Number(o['timestamp'] ?? Date.now()), p: prix, s: taille, c: sens === 'BUY' ? 0 : 1, bb, ba });
      }
      continue;
    }

    if (genre === 'last_trade_price') {
      const jetonId = String(o['asset_id'] ?? '');
      if (!jetonId) continue;
      const j = jetonsSuivis.get(jetonId);
      const prix = Number(o['price']);
      const taille = Number(o['size']);
      const bps = String(o['fee_rate_bps'] ?? '?');
      etat.echanges += 1;
      ecrireTrame({ E: indexDe(jetonId, j), t: Number(o['timestamp'] ?? Date.now()), p: prix, s: taille, c: String(o['side'] ?? ''), f: bps });
      if (j) {
        const s = seauDe(j.marche.slug, Math.floor(Date.now() / 60_000));
        s.echanges += 1;
        if (Number.isFinite(prix) && Number.isFinite(taille)) s.notionnel += prix * taille;
        s.fraisBps[bps] = (s.fraisBps[bps] ?? 0) + 1;
      }
      continue;
    }

    if (genre === 'book') {
      // Un instantane de carnet : on en garde le haut, pas les 200 niveaux.
      const jetonId = String(o['asset_id'] ?? '');
      if (!jetonId) continue;
      const haut = (brut2: unknown, sens: 'max' | 'min'): { prix: number; taille: number } | null => {
        if (!Array.isArray(brut2)) return null;
        let meilleur: { prix: number; taille: number } | null = null;
        for (const n of brut2) {
          if (typeof n !== 'object' || n === null) continue;
          const prix = Number((n as Record<string, unknown>)['price']);
          const taille = Number((n as Record<string, unknown>)['size']);
          if (!Number.isFinite(prix)) continue;
          if (!meilleur || (sens === 'max' ? prix > meilleur.prix : prix < meilleur.prix)) meilleur = { prix, taille };
        }
        return meilleur;
      };
      const achat = haut(o['bids'], 'max');
      const vente = haut(o['asks'], 'min');
      const actuel = carnet.get(jetonId) ?? { achat: null, vente: null, tailleAchat: 0 };
      carnet.set(jetonId, {
        achat: achat?.prix ?? actuel.achat,
        vente: vente?.prix ?? actuel.vente,
        tailleAchat: achat?.taille ?? actuel.tailleAchat,
      });

      // 🔴 L ANCRE DU REJEU. On ecrit le carnet COMPLET, pas son haut : c est
      // la seule ligne qui permette a un rejeu de connaitre les niveaux qui ne
      // bougent pas. Au plus un toutes les INSTANTANE_S secondes par jeton
      // (le flux en envoie 5 par seconde).
      const maintenant = Date.now();
      const vu = dernierInstantane.get(jetonId) ?? 0;
      if (maintenant - vu >= INSTANTANE_S * 1_000) {
        dernierInstantane.set(jetonId, maintenant);
        // Compacte : [prix, taille] au lieu de {"price":…,"size":…} — trois
        // fois moins d octets pour la meme matiere, sur 99 niveaux.
        const plat = (brut2: unknown): [number, number][] => {
          if (!Array.isArray(brut2)) return [];
          const sortie: [number, number][] = [];
          for (const n of brut2) {
            if (typeof n !== 'object' || n === null) continue;
            const p = Number((n as Record<string, unknown>)['price']);
            const s = Number((n as Record<string, unknown>)['size']);
            if (Number.isFinite(p) && Number.isFinite(s) && s > 0) sortie.push([p, s]);
          }
          return sortie;
        };
        ecrireTrame({
          B: indexDe(jetonId, jetonsSuivis.get(jetonId)),
          t: Number(o['timestamp'] ?? maintenant),
          a: plat(o['bids']),
          v: plat(o['asks']),
        });
      }
    }
  }
}

function brancher(): void {
  if (jetonsSuivis.size === 0) return;
  const s = new WebSocket(FLUX);
  ws = s;
  s.addEventListener('open', () => {
    s.send(JSON.stringify({ assets_ids: [...jetonsSuivis.keys()], type: 'market' }));
    console.log(`[${new Date().toISOString()}] WSS ouvert, ${jetonsSuivis.size} jetons.`);
  });
  s.addEventListener('message', (ev: MessageEvent) => traiterTrame(typeof ev.data === 'string' ? ev.data : String(ev.data)));
  s.addEventListener('error', () => {
    etat.derniereErreur = `WSS en erreur a ${new Date().toISOString()}`;
  });
  s.addEventListener('close', () => {
    if (ws !== s) return; // fermeture voulue, un autre socket a pris la suite
    etat.reconnexions += 1;
    console.log('WSS ferme, rebranchement dans 2 s.');
    setTimeout(brancher, 2_000);
  });
}

/** Redecouvre les marches ouverts et rebranche si l ensemble a change. */
async function rafraichirMarches(): Promise<void> {
  let marches: Marche[];
  try {
    marches = await marchesAVenir(MARCHES_SUIVIS);
  } catch (e) {
    etat.derniereErreur = `decouverte: ${e instanceof Error ? e.message : String(e)}`;
    return;
  }
  const neuf = marches.map((m) => m.slug).sort().join(',');
  const vieux = marchesSuivis.map((m) => m.slug).sort().join(',');
  if (neuf === vieux) return;

  marchesSuivis = marches;
  etat.marches = marches.map((m) => m.slug);
  const table = new Map<string, Jeton>();
  for (const m of marches) {
    table.set(m.jetons[0], { marche: m, cote: 'YES', index: 0 });
    table.set(m.jetons[1], { marche: m, cote: 'NO', index: 0 });
  }
  jetonsSuivis = table;
  console.log(`[${new Date().toISOString()}] marches suivis : ${etat.marches.join(' ')}`);

  // Le canal ne sait pas s abonner en plus : on reprend une ligne neuve.
  const ancien = ws;
  ws = null;
  try {
    ancien?.close();
  } catch {
    /* deja ferme */
  }
  brancher();
}

// ------------------------------------------------------------- la retention

async function purger(): Promise<void> {
  const limite = Date.now() - RETENTION_JOURS * 86_400_000;
  try {
    for (const nom of await readdir(chemin(DOSSIER_TRAMES))) {
      const u = chemin(new URL(nom, DOSSIER_TRAMES));
      const s = await stat(u);
      if (s.mtimeMs < limite) {
        await unlink(u);
        console.log(`purge : ${nom}`);
      }
    }
  } catch (e) {
    etat.derniereErreur = `purge: ${e instanceof Error ? e.message : String(e)}`;
  }
}

// ------------------------------------------------------------------- /sante

function servirSante(): void {
  const serveur = createServer((req, res) => {
    if (req.url !== '/sante') {
      res.writeHead(404).end('non');
      return;
    }
    const silence = etat.derniereTrame === 0 ? null : Math.round((Date.now() - etat.derniereTrame) / 1000);
    // 🔴 La porte du smoke-test. Un collecteur qui tourne sans recevoir une
    // seule trame est MORT, pas sain : il doit le dire par un 503.
    const vivant = etat.derniereTrame > 0 && silence !== null && silence < 120;
    const corps = {
      vivant,
      depuisS: Math.round((Date.now() - etat.demarre) / 1000),
      silenceS: silence,
      trames: etat.trames,
      echanges: etat.echanges,
      lignesAgregat: etat.lignesAgregat,
      octetsTrames: etat.octetsTrames,
      reconnexions: etat.reconnexions,
      marches: etat.marches,
      derniereErreur: etat.derniereErreur,
      retentionJours: RETENTION_JOURS,
    };
    res.writeHead(vivant ? 200 : 503, { 'content-type': 'application/json' }).end(JSON.stringify(corps, null, 2));
  });
  serveur.listen(PORT_SANTE, () => console.log(`/sante sur le ${PORT_SANTE}`));
}

// ------------------------------------------------------------------ principal

async function principal(): Promise<void> {
  await mkdir(chemin(DOSSIER_AGREGAT), { recursive: true });
  await mkdir(chemin(DOSSIER_TRAMES), { recursive: true });
  servirSante();
  await ouvrirFluxSiBesoin();
  await purger();
  await rafraichirMarches();

  const minuteurs = [
    setInterval(() => void ouvrirFluxSiBesoin(), 30_000),
    setInterval(() => void rafraichirMarches(), 20_000),
    setInterval(() => echantillonner(jetonsSuivis, marchesSuivis), 1_000),
    setInterval(() => {
      if (ws?.readyState === WebSocket.OPEN) ws.send('PING');
    }, 10_000),
    setInterval(() => void purger(), 3_600_000),
    setInterval(() => {
      const s = etat.derniereTrame ? Math.round((Date.now() - etat.derniereTrame) / 1000) : -1;
      console.log(`[${new Date().toISOString()}] ${etat.trames} trames, ${etat.echanges} echanges, ${etat.lignesAgregat} lignes, silence ${s}s`);
    }, 60_000),
  ];

  const arreter = async (signal: string): Promise<void> => {
    console.log(`\n${signal} : on verse les seaux en cours et on ferme.`);
    for (const t of minuteurs) clearInterval(t);
    const encours = ws;
    ws = null;
    try {
      encours?.close();
    } catch {
      /* deja ferme */
    }
    for (const s of seaux.values()) await verserSeau(s);
    await new Promise<void>((r) => {
      if (!fluxBrut) return r();
      fluxBrut.gz.end(() => r());
    });
    process.exit(0);
  };
  process.on('SIGTERM', () => void arreter('SIGTERM'));
  process.on('SIGINT', () => void arreter('SIGINT'));
}

void margeTaker; // garde la marge taker a portee pour la suite (sortie de jambe)
await principal();
