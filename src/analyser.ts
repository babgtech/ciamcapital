// Analyse un enregistrement brut. Ecrit contre des trames REELLES, pas contre une doc.
//
// Formes observees le 30/11/2026 :
//   price_change     { market, timestamp, price_changes: [{ asset_id, price, size, side, best_bid, best_ask }] }
//   book             { market, asset_id, timestamp, bids, asks, tick_size, last_trade_price }
//   last_trade_price { market, asset_id, price, size, fee_rate_bps, side, timestamp }
//
//   node src/analyser.ts donnees/brut-....jsonl

import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { CLOB } from './place.ts';

const chemin = process.argv[2];
if (!chemin) {
  console.error('usage: node src/analyser.ts <fichier.jsonl>');
  process.exit(1);
}

type Cote = { achat: number | null; tailleAchat: number };
type Marche = {
  jetons: Map<string, Cote>;
  /** marge en cents -> nombre d'observations */
  histo: Map<number, number>;
  /** secondes avant la fin -> somme des marges et compte */
  parReste: Map<number, { somme: number; n: number }>;
  /** paires disponibles au meilleur des deux achats, quand les deux sont connus */
  pairesVues: number[];
  dernierT: number;
};

const marches = new Map<string, Marche>();
const fraisVus = new Map<string, number>();
const echanges: { prix: number; taille: number; frais: string }[] = [];
let lignes = 0;
let genres = new Map<string, number>();

function marche(id: string): Marche {
  let m = marches.get(id);
  if (!m) {
    m = { jetons: new Map(), histo: new Map(), parReste: new Map(), pairesVues: [], dernierT: 0 };
    marches.set(id, m);
  }
  return m;
}

/** Les deux jambes sont symetriques : la marge ne depend pas de savoir qui est YES. */
function noterMarge(m: Marche, tMs: number): void {
  const cotes = [...m.jetons.values()];
  if (cotes.length !== 2) return;
  const [a, b] = cotes as [Cote, Cote];
  if (a.achat === null || b.achat === null) return;
  const marge = 1 - (a.achat + b.achat);
  const cents = Math.round(marge * 100);
  m.histo.set(cents, (m.histo.get(cents) ?? 0) + 1);
  m.pairesVues.push(Math.min(a.tailleAchat, b.tailleAchat));
  m.dernierT = Math.max(m.dernierT, tMs);
}

const flux = createInterface({ input: createReadStream(chemin, 'utf8'), crlfDelay: Infinity });
for await (const ligne of flux) {
  if (!ligne.trim()) continue;
  lignes += 1;
  let enveloppe: { t: number; brut: string };
  try {
    enveloppe = JSON.parse(ligne) as { t: number; brut: string };
  } catch {
    continue;
  }
  let corps: unknown;
  try {
    corps = JSON.parse(enveloppe.brut);
  } catch {
    continue;
  }
  for (const item of Array.isArray(corps) ? corps : [corps]) {
    if (typeof item !== 'object' || item === null) continue;
    const o = item as Record<string, unknown>;
    const genre = String(o['event_type'] ?? 'inconnu');
    genres.set(genre, (genres.get(genre) ?? 0) + 1);
    const idMarche = typeof o['market'] === 'string' ? o['market'] : null;
    if (!idMarche) continue;
    const m = marche(idMarche);
    const tMs = Number(o['timestamp']) || enveloppe.t;

    if (genre === 'book') {
      const jeton = String(o['asset_id'] ?? '');
      const bids = Array.isArray(o['bids']) ? o['bids'] : [];
      let meilleur: number | null = null;
      let taille = 0;
      for (const n of bids) {
        if (typeof n !== 'object' || n === null) continue;
        const p = Number((n as Record<string, unknown>)['price']);
        const s = Number((n as Record<string, unknown>)['size']);
        if (!Number.isFinite(p)) continue;
        if (meilleur === null || p > meilleur) {
          meilleur = p;
          taille = Number.isFinite(s) ? s : 0;
        }
      }
      if (jeton) m.jetons.set(jeton, { achat: meilleur, tailleAchat: taille });
      noterMarge(m, tMs);
    } else if (genre === 'price_change') {
      const chgs = Array.isArray(o['price_changes']) ? o['price_changes'] : [];
      for (const c of chgs) {
        if (typeof c !== 'object' || c === null) continue;
        const ch = c as Record<string, unknown>;
        const jeton = typeof ch['asset_id'] === 'string' ? ch['asset_id'] : null;
        if (!jeton) continue;
        const bb = Number(ch['best_bid']);
        const actuel = m.jetons.get(jeton) ?? { achat: null, tailleAchat: 0 };
        // `size` est la taille au niveau modifie, utile seulement si c'est le meilleur achat.
        const taille = Number(ch['size']);
        const auMeilleur = Number(ch['price']) === bb;
        m.jetons.set(jeton, {
          achat: Number.isFinite(bb) ? bb : actuel.achat,
          tailleAchat: auMeilleur && Number.isFinite(taille) ? taille : actuel.tailleAchat,
        });
      }
      noterMarge(m, tMs);
    } else if (genre === 'last_trade_price') {
      const frais = String(o['fee_rate_bps'] ?? 'absent');
      fraisVus.set(frais, (fraisVus.get(frais) ?? 0) + 1);
      echanges.push({ prix: Number(o['price']), taille: Number(o['size']), frais });
    }
  }
}

console.log(`${lignes} trames lues depuis ${chemin}`);
console.log(`genres : ${[...genres.entries()].map(([g, n]) => `${g}=${n}`).join('  ')}\n`);

console.log('=== LE FRAIS, mesure sur des echanges reels ===');
for (const [v, n] of [...fraisVus.entries()].sort((a, b) => b[1] - a[1])) {
  console.log(`  fee_rate_bps = "${v}"  sur ${n} echanges`);
}
if (echanges.length) {
  const notionnel = echanges.reduce((a, e) => a + (e.prix || 0) * (e.taille || 0), 0);
  console.log(`  ${echanges.length} echanges, notionnel ${notionnel.toFixed(2)} USDC`);
}

// La fin de chaque marche, pour relier la marge au temps restant.
const fins = new Map<string, number>();
for (const id of marches.keys()) {
  try {
    const r = await fetch(`${CLOB}/markets/${id}`, { headers: { accept: 'application/json' } });
    if (!r.ok) continue;
    const b = (await r.json()) as { end_date_iso?: string };
    const t = Date.parse(b.end_date_iso ?? '');
    if (Number.isFinite(t)) fins.set(id, t);
  } catch {
    /* sans la fin, on affiche quand meme la distribution */
  }
}

console.log('\n=== LA MARGE, par marche (en cents par paire) ===');
for (const [id, m] of marches) {
  const total = [...m.histo.values()].reduce((a, b) => a + b, 0);
  if (total === 0) continue;
  const fin = fins.get(id);
  console.log(`\n  marche ${id.slice(0, 12)}...  ${total} observations${fin ? `  fin ${new Date(fin).toISOString().slice(11, 19)}` : ''}`);
  const cles = [...m.histo.keys()].sort((a, b) => a - b);
  for (const c of cles) {
    const n = m.histo.get(c) ?? 0;
    const part = (n / total) * 100;
    const barre = '#'.repeat(Math.max(1, Math.round(part / 2)));
    console.log(`    ${String(c).padStart(4)} cents : ${String(n).padStart(6)}  ${part.toFixed(1).padStart(5)}%  ${barre}`);
  }
  const positives = cles.filter((c) => c > 0).reduce((a, c) => a + (m.histo.get(c) ?? 0), 0);
  console.log(`    => marge POSITIVE ${((positives / total) * 100).toFixed(1)}% du temps`);
  if (m.pairesVues.length) {
    const tri = [...m.pairesVues].sort((a, b) => a - b);
    const med = tri[Math.floor(tri.length / 2)] ?? 0;
    console.log(`    => paires au meilleur des deux achats : mediane ${med.toFixed(0)}  (min ${tri[0]?.toFixed(0)} / max ${tri[tri.length - 1]?.toFixed(0)})`);
  }
}
