// Sonde le marche BTC 5 minutes EN COURS, et echantillonne son carnet.
const GAMMA = 'https://gamma-api.polymarket.com';
const CLOB = 'https://clob.polymarket.com';

async function jget(url) {
  const t0 = Date.now();
  const r = await fetch(url, { headers: { accept: 'application/json' } });
  const ms = Date.now() - t0;
  let body = null;
  try { body = await r.json(); } catch { body = null; }
  return { ok: r.ok, code: r.status, ms, body };
}
const L = (...a) => console.log(...a);

const t = (await jget(`${CLOB}/time`)).body;
const maintenant = Number(t);
L(`heure place = ${maintenant} (${new Date(maintenant * 1000).toISOString()})`);

// Les bornes 5 min : la prochaine fin, et les deux suivantes.
const bornes = [];
for (let i = 1; i <= 3; i++) bornes.push((Math.floor(maintenant / 300) + i) * 300);
// Et celle qui vient de finir, pour comparer.
bornes.unshift(Math.floor(maintenant / 300) * 300);

let vivant = null;
for (const b of bornes) {
  const slug = `btc-updown-5m-${b}`;
  const r = await jget(`${GAMMA}/events?slug=${slug}`);
  const ev = Array.isArray(r.body) ? r.body[0] : null;
  if (!ev) { L(`  ${slug} -> ABSENT (code=${r.code})`); continue; }
  const m = ev.markets?.[0];
  const reste = b - maintenant;
  L(`\n  ${slug}  reste=${reste}s  ferme=${ev.closed}`);
  if (!m) { L('    (pas de marche dans l event)'); continue; }
  L(`    question   : ${m.question}`);
  L(`    ordres     : accepte=${m.acceptingOrders} actif=${m.active} ferme=${m.closed}`);
  L(`    tick       : ${m.orderPriceMinTickSize}   taille mini : ${m.orderMinSize}`);
  L(`    negRisk    : ${m.negRisk}`);
  L(`    carnet     : bid=${m.bestBid} ask=${m.bestAsk} spread=${m.spread} dernier=${m.lastTradePrice}`);
  L(`    volume     : 24h=${m.volume24hr} total=${m.volumeNum}  liquidite=${m.liquidityNum}`);
  L(`    RECOMPENSES: min=${m.rewardsMinSize} ecartMax=${m.rewardsMaxSpread} taux=${JSON.stringify(m.clobRewards ?? null)}`);
  L(`    tokens     : ${m.clobTokenIds}`);
  if (!vivant && m.acceptingOrders && reste > 30) vivant = { ev, m, fin: b };
}

if (!vivant) { L('\nAUCUN marche 5m ouvert aux ordres. Rien a echantillonner.'); process.exit(0); }

const tokens = JSON.parse(vivant.m.clobTokenIds);
L(`\n=== Marche retenu : ${vivant.ev.slug} (fin dans ${vivant.fin - maintenant}s)`);

// Le detail cote CLOB : les frais, la verite de la place.
const d = await jget(`${CLOB}/markets/${vivant.m.conditionId}`);
if (d.ok) {
  const b = d.body;
  L(`CLOB: tick=${b.minimum_tick_size} minOrdre=${b.minimum_order_size} negRisk=${b.neg_risk}`);
  L(`CLOB: FRAIS maker=${b.maker_base_fee} taker=${b.taker_base_fee}`);
  L(`CLOB: jetons=${(b.tokens ?? []).map((x) => `${x.outcome}:${x.token_id.slice(0, 10)}`).join(' ')}`);
}

// Echantillonnage : a quelle vitesse ce carnet bouge-t-il vraiment ?
L('\n=== Echantillon du carnet YES, toutes les 1,5 s ===');
L('t(s)  latence  meilleurAchat   meilleureVente  ecart   profond.achat  profond.vente');
const t0 = Date.now();
let precedentMid = null;
let sautMax = 0;
const ecarts = [];
for (let i = 0; i < 24; i++) {
  const r = await jget(`${CLOB}/book?token_id=${tokens[0]}`);
  if (!r.ok) { L(`  code=${r.code}`); break; }
  const bids = (r.body.bids ?? []).map((x) => ({ p: +x.price, s: +x.size })).sort((a, b) => b.p - a.p);
  const asks = (r.body.asks ?? []).map((x) => ({ p: +x.price, s: +x.size })).sort((a, b) => a.p - b.p);
  const ba = bids[0], bv = asks[0];
  const ecart = ba && bv ? bv.p - ba.p : null;
  if (ecart !== null) ecarts.push(ecart);
  const mid = ba && bv ? (ba.p + bv.p) / 2 : null;
  if (mid !== null && precedentMid !== null) sautMax = Math.max(sautMax, Math.abs(mid - precedentMid));
  precedentMid = mid;
  const secs = ((Date.now() - t0) / 1000).toFixed(1).padStart(5);
  L(`${secs} ${String(r.ms).padStart(5)}ms   ${ba ? `${ba.p.toFixed(3)}x${String(ba.s).padEnd(7)}` : '   -        '}  ${bv ? `${bv.p.toFixed(3)}x${String(bv.s).padEnd(7)}` : '   -        '}  ${ecart !== null ? ecart.toFixed(3) : '  -  '}   ${bids.length} niveaux      ${asks.length} niveaux`);
  await new Promise((r) => setTimeout(r, 1500));
}
if (ecarts.length) {
  const moy = ecarts.reduce((a, b) => a + b, 0) / ecarts.length;
  L(`\nECART moyen = ${moy.toFixed(4)}  (min ${Math.min(...ecarts).toFixed(3)} / max ${Math.max(...ecarts).toFixed(3)})`);
  L(`SAUT max du milieu entre deux lectures (1,5 s) = ${sautMax.toFixed(4)}`);
}
