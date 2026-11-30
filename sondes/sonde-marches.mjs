// Sonde en lecture seule : trouve les marches Bitcoin courts et lit leur carnet.
// Aucune cle, aucun ordre. On mesure avant d'ecrire le moteur.

const GAMMA = 'https://gamma-api.polymarket.com';
const CLOB = 'https://clob.polymarket.com';

async function jget(url) {
  const t0 = Date.now();
  const r = await fetch(url, { headers: { accept: 'application/json' } });
  const ms = Date.now() - t0;
  let body = null;
  try { body = await r.json(); } catch { body = await r.text().catch(() => null); }
  return { ok: r.ok, code: r.status, ms, body };
}

function ligne(...a) { console.log(...a); }

// 1. Les marches qui se terminent le plus tot = les marches courts.
async function marchesCourts() {
  const url = `${GAMMA}/markets?closed=false&active=true&limit=40&order=endDate&ascending=true`;
  const r = await jget(url);
  ligne(`\n[1] GAMMA markets (fin la plus proche)  code=${r.code} en ${r.ms}ms`);
  if (!r.ok || !Array.isArray(r.body)) { ligne('    corps inattendu:', JSON.stringify(r.body).slice(0, 400)); return []; }
  ligne(`    ${r.body.length} marches`);
  const now = Date.now();
  const courts = r.body.filter((m) => {
    const fin = Date.parse(m.endDate || m.end_date || '');
    return Number.isFinite(fin) && fin > now;
  });
  for (const m of courts.slice(0, 12)) {
    const fin = Date.parse(m.endDate);
    const resteS = Math.round((fin - now) / 1000);
    ligne(`    - ${String(m.question).slice(0, 62)}`);
    ligne(`      slug=${m.slug}`);
    ligne(`      reste=${resteS}s  tick=${m.orderPriceMinTickSize}  minSize=${m.orderMinSize}  negRisk=${m.negRisk}  ordres=${m.acceptingOrders}`);
    ligne(`      bid=${m.bestBid} ask=${m.bestAsk} spread=${m.spread} dernier=${m.lastTradePrice} volume24h=${m.volume24hr}`);
    ligne(`      tokens=${m.clobTokenIds}`);
  }
  return courts;
}

// 2. La serie des marches crypto recurrents (up or down).
async function serieCrypto() {
  for (const q of ['bitcoin up or down', 'bitcoin 5 minute']) {
    const r = await jget(`${GAMMA}/public-search?q=${encodeURIComponent(q)}&limit_per_type=4`);
    ligne(`\n[2] GAMMA public-search "${q}"  code=${r.code} en ${r.ms}ms`);
    if (!r.ok) { ligne('    ', JSON.stringify(r.body).slice(0, 200)); continue; }
    const ev = r.body?.events ?? [];
    for (const e of ev.slice(0, 4)) {
      ligne(`    - event ${e.slug}  fin=${e.endDate}  marches=${e.markets?.length ?? '?'}`);
    }
  }
}

// 3. Le carnet reel, cote CLOB, sur le premier marche court trouve.
async function carnet(tokenId) {
  const r = await jget(`${CLOB}/book?token_id=${tokenId}`);
  ligne(`\n[3] CLOB book token=${tokenId.slice(0, 14)}...  code=${r.code} en ${r.ms}ms`);
  if (!r.ok) { ligne('    ', JSON.stringify(r.body).slice(0, 300)); return; }
  const b = r.body;
  const bids = (b.bids ?? []).slice(-6).reverse();
  const asks = (b.asks ?? []).slice(-6);
  ligne(`    tick=${b.tick_size ?? '?'}  min_order=${b.min_order_size ?? '?'}  neg_risk=${b.neg_risk ?? '?'}`);
  ligne('    ASKS (vente) ' + asks.map((a) => `${a.price}x${a.size}`).join('  '));
  ligne('    BIDS (achat) ' + bids.map((a) => `${a.price}x${a.size}`).join('  '));
  const meilleurAchat = bids.length ? Number(bids[0].price) : null;
  const meilleureVente = asks.length ? Number(asks[asks.length - 1].price) : null;
  if (meilleurAchat !== null && meilleureVente !== null) {
    ligne(`    => ecart = ${(meilleureVente - meilleurAchat).toFixed(4)} (c'est CA que le maker peut esperer encaisser)`);
  }
}

// 4. Les contraintes de la place : horodatage, et le detail du marche cote CLOB.
async function contraintes(conditionId) {
  const s = await jget(`${CLOB}/time`);
  ligne(`\n[4] CLOB /time code=${s.code} en ${s.ms}ms  -> ${JSON.stringify(s.body).slice(0, 60)}`);
  if (conditionId) {
    const m = await jget(`${CLOB}/markets/${conditionId}`);
    ligne(`    CLOB /markets/{id} code=${m.code}`);
    if (m.ok) {
      const b = m.body;
      ligne(`    tick=${b.minimum_tick_size}  min_order=${b.minimum_order_size}  neg_risk=${b.neg_risk}  actif=${b.active}  ferme=${b.closed}`);
      ligne(`    maker_fee=${b.maker_base_fee}  taker_fee=${b.taker_base_fee}`);
      ligne(`    accepte_ordres=${b.accepting_orders}  fin=${b.end_date_iso}`);
    }
  }
}

const courts = await marchesCourts();
await serieCrypto();
const premier = courts[0];
if (premier) {
  let tokens = [];
  try { tokens = JSON.parse(premier.clobTokenIds); } catch {}
  if (tokens[0]) await carnet(tokens[0]);
  await contraintes(premier.conditionId);
} else {
  ligne('\nAucun marche court trouve — on ne peut pas lire de carnet.');
  await contraintes(null);
}
