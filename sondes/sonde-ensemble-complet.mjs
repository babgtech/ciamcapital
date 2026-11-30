// LA mesure qui decide : peut-on acheter YES et NO pour moins de 1,00 $ au total ?
// Les deux jetons ont des carnets SEPARES. On ne suppose pas qu'ils se repondent : on lit les deux.
const GAMMA = 'https://gamma-api.polymarket.com';
const CLOB = 'https://clob.polymarket.com';

async function jget(url) {
  const r = await fetch(url, { headers: { accept: 'application/json' } });
  let body = null;
  try { body = await r.json(); } catch { body = null; }
  return { ok: r.ok, code: r.status, body };
}
const L = (...a) => console.log(...a);

const maintenant = Number((await jget(`${CLOB}/time`)).body);
// Le marche qui a le plus de temps devant lui parmi ceux ouverts.
let cible = null;
for (let i = 1; i <= 4; i++) {
  const ts = (Math.floor(maintenant / 300) + i) * 300;
  const r = await jget(`${GAMMA}/events?slug=btc-updown-5m-${ts}`);
  const m = (Array.isArray(r.body) ? r.body[0] : null)?.markets?.[0];
  if (m?.acceptingOrders && ts - maintenant > 60) { cible = { m, fin: ts }; break; }
}
if (!cible) { L('aucun marche ouvert'); process.exit(0); }

const [tYes, tNo] = JSON.parse(cible.m.clobTokenIds);
L(`marche : ${cible.m.question}`);
L(`fin dans ${cible.fin - maintenant}s   tick=${cible.m.orderPriceMinTickSize}  mini=${cible.m.orderMinSize} parts\n`);

function cote(livre) {
  const bids = (livre.bids ?? []).map((x) => ({ p: +x.price, s: +x.size })).sort((a, b) => b.p - a.p);
  const asks = (livre.asks ?? []).map((x) => ({ p: +x.price, s: +x.size })).sort((a, b) => a.p - b.p);
  return { bids, asks };
}

L('           ACHAT YES      ACHAT NO     somme   marge    |  VENTE YES     VENTE NO     somme   marge');
L('           (maker)        (maker)              maker    |  (taker)       (taker)              taker');
const margesMaker = [];
const margesTaker = [];
let tailleMaker = 0;

for (let i = 0; i < 20; i++) {
  const [ry, rn] = await Promise.all([
    jget(`${CLOB}/book?token_id=${tYes}`),
    jget(`${CLOB}/book?token_id=${tNo}`),
  ]);
  if (!ry.ok || !rn.ok) { L(`  codes ${ry.code}/${rn.code}`); break; }
  const y = cote(ry.body), n = cote(rn.body);
  const yb = y.bids[0], nb = n.bids[0], ya = y.asks[0], na = n.asks[0];

  // Jambes maker : on REJOINT les deux meilleurs achats. Si la somme < 1, la paire est gagnante.
  const sommeMaker = yb && nb ? yb.p + nb.p : null;
  const margeMaker = sommeMaker !== null ? 1 - sommeMaker : null;
  // Jambes taker : on PREND les deux ventes. Instantane, aucun risque de jambe, mais frais taker.
  const sommeTaker = ya && na ? ya.p + na.p : null;
  const margeTaker = sommeTaker !== null ? 1 - sommeTaker : null;

  if (margeMaker !== null) { margesMaker.push(margeMaker); tailleMaker = Math.max(tailleMaker, Math.min(yb.s, nb.s)); }
  if (margeTaker !== null) margesTaker.push(margeTaker);

  const f = (x, d = 3) => (x === null || x === undefined ? '  -  ' : x.toFixed(d));
  L(`  ${String(i).padStart(2)}  ${f(yb?.p, 2)}x${String(yb?.s ?? '-').padEnd(7)} ${f(nb?.p, 2)}x${String(nb?.s ?? '-').padEnd(7)} ${f(sommeMaker)} ${f(margeMaker, 4)}  |  ${f(ya?.p, 2)}x${String(ya?.s ?? '-').padEnd(7)} ${f(na?.p, 2)}x${String(na?.s ?? '-').padEnd(7)} ${f(sommeTaker)} ${f(margeTaker, 4)}`);
  await new Promise((r) => setTimeout(r, 2000));
}

const stat = (a, nom) => {
  if (!a.length) return;
  const moy = a.reduce((x, y) => x + y, 0) / a.length;
  const positifs = a.filter((x) => x > 0).length;
  L(`\n${nom} : moyenne ${moy.toFixed(4)}  min ${Math.min(...a).toFixed(4)}  max ${Math.max(...a).toFixed(4)}  positive ${positifs}/${a.length} fois`);
};
stat(margesMaker, 'MARGE MAKER (rejoindre les deux achats)');
stat(margesTaker, 'MARGE TAKER (prendre les deux ventes)');

if (margesMaker.length) {
  const moy = margesMaker.reduce((x, y) => x + y, 0) / margesMaker.length;
  L(`\nPour 1,00 $ de gain a la marge maker moyenne : ${Math.ceil(1 / Math.max(moy, 1e-9))} paires`);
  L(`soit ~${(Math.ceil(1 / Math.max(moy, 1e-9)) * 1).toFixed(0)} $ de capital immobilise par aller-retour.`);
  L(`Taille minimale visible commune aux deux jambes : ${tailleMaker} parts (la plus petite des deux files).`);
}
