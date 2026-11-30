// Enregistreur BRUT du flux temps reel.
//
// Pourquoi brut : je ne connais pas par coeur la forme des trames de Polymarket, et
// deviner des noms de champs produirait un parseur qui mentirait en silence. Donc on
// enregistre tout tel quel, et on laisse la PREMIERE execution nous dire le protocole.
// Le parseur viendra ensuite, ecrit contre des trames reelles.
//
// Aucune cle, aucun ordre : lecture seule.
//
//   node src/enregistreur.ts [secondes]

import { appendFile, mkdir } from 'node:fs/promises';
import { WSS, marchesAVenir, margeMaker, type Marche } from './place.ts';

const secondes = Number(process.argv[2] ?? 180);
const DOSSIER = new URL('../donnees/', import.meta.url);

type Forme = { vus: number; clefs: Set<string>; exemple: string };

async function principal(): Promise<void> {
  await mkdir(DOSSIER, { recursive: true });

  const marches = await marchesAVenir(3);
  if (marches.length === 0) {
    console.error('Aucun marche 5 minutes ouvert aux ordres. Rien a enregistrer.');
    process.exitCode = 1;
    return;
  }

  const parJeton = new Map<string, { marche: Marche; cote: 'YES' | 'NO' }>();
  for (const m of marches) {
    parJeton.set(m.jetons[0], { marche: m, cote: 'YES' });
    parJeton.set(m.jetons[1], { marche: m, cote: 'NO' });
  }
  const jetons = [...parJeton.keys()];

  console.log(`Marches suivis (${marches.length}) :`);
  for (const m of marches) console.log(`  ${m.slug}  ${m.question}`);
  console.log(`${jetons.length} jetons. Enregistrement ${secondes}s vers ${DOSSIER.pathname}\n`);

  const fichier = new URL(`brut-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`, DOSSIER);
  const formes = new Map<string, Forme>();
  let trames = 0;
  let octets = 0;
  let premiere: number | null = null;
  // Le haut de carnet, rempli seulement si les trames nous laissent le lire.
  const hautDeCarnet = new Map<string, { achat: number | null; vente: number | null }>();

  const ws = new WebSocket(WSS);
  let tampon: string[] = [];

  const vider = async (): Promise<void> => {
    if (tampon.length === 0) return;
    const lot = tampon;
    tampon = [];
    await appendFile(fichier, lot.join(''), 'utf8');
  };

  ws.addEventListener('open', () => {
    console.log('WSS ouvert. Abonnement...');
    // Forme d'abonnement du canal « market ». Si elle est fausse, aucune trame n'arrivera
    // et le rapport final le dira franchement — c'est tout l'interet d'enregistrer brut.
    ws.send(JSON.stringify({ assets_ids: jetons, type: 'market' }));
  });

  ws.addEventListener('message', (ev: MessageEvent) => {
    const t = Date.now();
    const donnee = typeof ev.data === 'string' ? ev.data : String(ev.data);
    trames += 1;
    octets += donnee.length;
    premiere ??= t;
    tampon.push(JSON.stringify({ t, brut: donnee }) + '\n');

    if (donnee === 'PONG' || donnee === 'pong') return;

    let corps: unknown;
    try {
      corps = JSON.parse(donnee);
    } catch {
      noter(formes, 'NON-JSON', donnee);
      return;
    }
    // Le canal peut livrer une trame seule ou un tableau de trames.
    for (const item of Array.isArray(corps) ? corps : [corps]) {
      if (typeof item !== 'object' || item === null) {
        noter(formes, `scalaire:${typeof item}`, donnee);
        continue;
      }
      const o = item as Record<string, unknown>;
      const genre =
        (typeof o['event_type'] === 'string' && o['event_type']) ||
        (typeof o['type'] === 'string' && o['type']) ||
        'SANS-GENRE';
      noter(formes, genre, JSON.stringify(o).slice(0, 300), Object.keys(o));
      relever(o, hautDeCarnet);
    }
  });

  ws.addEventListener('error', () => console.error('WSS en erreur.'));
  ws.addEventListener('close', (ev: CloseEvent) => console.log(`WSS ferme (code ${ev.code}).`));

  // La place coupe les connexions inactives : on tient la ligne.
  const battement = setInterval(() => {
    if (ws.readyState === WebSocket.OPEN) ws.send('PING');
  }, 10_000);

  const ecriture = setInterval(() => void vider(), 1_000);

  const resume = setInterval(() => {
    const lignes: string[] = [];
    for (const m of marches) {
      const y = hautDeCarnet.get(m.jetons[0]);
      const n = hautDeCarnet.get(m.jetons[1]);
      const marge = margeMaker(y?.achat ?? null, n?.achat ?? null);
      if (marge === null) continue;
      lignes.push(`${m.slug.slice(-10)} YES${y?.achat?.toFixed(2)}+NO${n?.achat?.toFixed(2)} marge ${marge >= 0 ? '+' : ''}${marge.toFixed(4)}`);
    }
    console.log(`[${trames} trames, ${(octets / 1024).toFixed(0)} Ko] ${lignes.join('  |  ') || 'haut de carnet pas encore lisible'}`);
  }, 5_000);

  await new Promise((r) => setTimeout(r, secondes * 1_000));

  clearInterval(battement);
  clearInterval(ecriture);
  clearInterval(resume);
  await vider();
  try {
    ws.close();
  } catch {
    /* deja ferme */
  }

  console.log(`\n=== Ce que le flux a vraiment envoye ===`);
  console.log(`${trames} trames, ${(octets / 1024).toFixed(1)} Ko, vers ${fichier.pathname}`);
  if (trames === 0) {
    console.log('AUCUNE trame. La forme de l abonnement est donc fausse — a corriger avant d aller plus loin.');
    return;
  }
  const debit = premiere === null ? 0 : trames / Math.max((Date.now() - premiere) / 1000, 1);
  console.log(`debit ~${debit.toFixed(1)} trames/s`);
  for (const [genre, f] of [...formes.entries()].sort((a, b) => b[1].vus - a[1].vus)) {
    console.log(`\n  ${genre}  (${f.vus} fois)`);
    console.log(`    champs : ${[...f.clefs].join(', ')}`);
    console.log(`    exemple: ${f.exemple}`);
  }
}

function noter(formes: Map<string, Forme>, genre: string, exemple: string, clefs: string[] = []): void {
  const f = formes.get(genre) ?? { vus: 0, clefs: new Set<string>(), exemple };
  f.vus += 1;
  for (const c of clefs) f.clefs.add(c);
  formes.set(genre, f);
}

/**
 * Tente de relever le haut de carnet sans rien supposer : on cherche un identifiant de
 * jeton et des niveaux, quels que soient leurs noms. Si la forme ne s'y prete pas, on
 * ne note rien plutot que d'inventer un chiffre.
 */
function relever(o: Record<string, unknown>, dans: Map<string, { achat: number | null; vente: number | null }>): void {
  const jeton = ['asset_id', 'assetId', 'token_id', 'tokenId'].map((k) => o[k]).find((v) => typeof v === 'string');
  if (typeof jeton !== 'string') return;
  const meilleur = (brut: unknown, sens: 'max' | 'min'): number | null => {
    if (!Array.isArray(brut)) return null;
    const prix = brut
      .map((n) => (typeof n === 'object' && n !== null ? Number((n as Record<string, unknown>)['price']) : NaN))
      .filter((p) => Number.isFinite(p));
    if (prix.length === 0) return null;
    return sens === 'max' ? Math.max(...prix) : Math.min(...prix);
  };
  const achat = meilleur(o['bids'] ?? o['buys'], 'max');
  const vente = meilleur(o['asks'] ?? o['sells'], 'min');
  if (achat === null && vente === null) return;
  const actuel = dans.get(jeton) ?? { achat: null, vente: null };
  dans.set(jeton, { achat: achat ?? actuel.achat, vente: vente ?? actuel.vente });
}

await principal();
