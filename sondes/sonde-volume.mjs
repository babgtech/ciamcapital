// Combien s'echange VRAIMENT dans un marche BTC 5 minutes termine ?
// C'est le nombre qui decide si un market maker peut y vivre.
const GAMMA = 'https://gamma-api.polymarket.com';
const CLOB = 'https://clob.polymarket.com';
const DATA = 'https://data-api.polymarket.com';

async function jget(url) {
  const r = await fetch(url, { headers: { accept: 'application/json' } });
  let body = null;
  try { body = await r.json(); } catch { body = null; }
  return { ok: r.ok, code: r.status, body };
}
const L = (...a) => console.log(...a);

const maintenant = Number((await jget(`${CLOB}/time`)).body);
const borne = Math.floor(maintenant / 300) * 300;

// Les 6 marches 5m qui viennent de se terminer.
L('=== Volume reellement echange, marches 5m TERMINES ===');
const termines = [];
for (let i = 1; i <= 6; i++) {
  const ts = borne - i * 300;
  const r = await jget(`${GAMMA}/events?slug=btc-updown-5m-${ts}`);
  const ev = Array.isArray(r.body) ? r.body[0] : null;
  const m = ev?.markets?.[0];
  if (!m) { L(`  -${i * 5}min : ABSENT`); continue; }
  L(`  fini il y a ${String(Math.round((maintenant - ts) / 60)).padStart(2)} min : volume=${String(m.volumeNum ?? 0).padStart(10)}  liquidite=${String(Math.round(m.liquidityNum ?? 0)).padStart(7)}  resolu=${m.umaResolutionStatus ?? m.closed}  prixFinal=${m.outcomePrices}`);
  termines.push(m);
}

// Les echanges, un par un, sur le marche termine le plus recent.
const cible = termines[0];
if (cible) {
  L(`\n=== Les echanges de ${cible.slug} ===`);
  const r = await jget(`${DATA}/trades?market=${cible.conditionId}&limit=500`);
  if (!r.ok || !Array.isArray(r.body)) {
    L(`  data-api code=${r.code} -> ${JSON.stringify(r.body).slice(0, 200)}`);
  } else {
    const tr = r.body;
    L(`  ${tr.length} echanges`);
    const tailles = tr.map((x) => Number(x.size) || 0).sort((a, b) => a - b);
    const notionnel = tr.reduce((a, x) => a + (Number(x.size) || 0) * (Number(x.price) || 0), 0);
    if (tailles.length) {
      const med = tailles[Math.floor(tailles.length / 2)];
      L(`  notionnel total = ${notionnel.toFixed(2)} USDC`);
      L(`  taille mediane = ${med}  min=${tailles[0]}  max=${tailles[tailles.length - 1]}`);
      const parPrix = new Map();
      for (const x of tr) parPrix.set(x.price, (parPrix.get(x.price) || 0) + 1);
      L(`  prix touches : ${[...parPrix.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([p, n]) => `${p}(${n})`).join(' ')}`);
      // Le rythme : combien d'echanges par minute ?
      const ts = tr.map((x) => Number(x.timestamp) || 0).filter(Boolean).sort((a, b) => a - b);
      if (ts.length > 1) {
        const duree = (ts[ts.length - 1] - ts[0]) / 60;
        L(`  rythme = ${(tr.length / Math.max(duree, 0.1)).toFixed(1)} echanges/min sur ${duree.toFixed(1)} min`);
      }
    }
  }

  // Le chemin du prix : de combien bouge-t-il en 5 minutes ?
  const tokens = JSON.parse(cible.clobTokenIds);
  const h = await jget(`${CLOB}/prices-history?market=${tokens[0]}&interval=1h&fidelity=1`);
  if (h.ok && h.body?.history?.length) {
    const pts = h.body.history.map((x) => Number(x.p));
    L(`\n=== Chemin du prix YES (${pts.length} points, pas de 1 min) ===`);
    L(`  ${pts.map((p) => p.toFixed(2)).join(' -> ')}`);
    let sautMax = 0;
    for (let i = 1; i < pts.length; i++) sautMax = Math.max(sautMax, Math.abs(pts[i] - pts[i - 1]));
    L(`  saut max en 1 min = ${sautMax.toFixed(3)}  (amplitude ${(Math.max(...pts) - Math.min(...pts)).toFixed(3)})`);
  } else {
    L(`\n  prices-history code=${h.code}`);
  }
}
