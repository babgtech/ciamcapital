// L EPREUVE DE LA TENDANCE. Deux parties, et la seconde est la seule qui
// compte vraiment : un REJEU sur les trames reelles enregistrees.
//
//   node sondes/epreuve-tendance.mjs
//   TRAMES=donnees/brut-....jsonl node sondes/epreuve-tendance.mjs
//
// 🔴 CE QUE LE REJEU PROUVE, ET QU AUCUN CAS INVENTE NE PROUVERAIT. Que
// `side` d un `last_trade_price` est bien la cote du TAKER — donc que
// `BUY` = pression haussiere, et que la detection n est pas INVERSEE. On le
// verifie en confrontant chaque echange au haut de carnet connu juste avant :
// un `BUY` doit se traiter AU ASK. Mesure du 02/12/2026 :
//
//      BUY  -> trade AU ASK : 302    BUY  -> trade au bid :  9
//      SELL -> trade AU BID :  75    SELL -> trade au ask :  2
//
// Si ce rapport s inverse un jour — autre marche, autre version du flux — le
// bot acheterait exactement quand le marche vend. C est la porte qui le dirait.

import { readFileSync, existsSync } from 'node:fs';
import { readdirSync } from 'node:fs';
import { Tendance } from '../src/tendance.ts';

let echecs = 0;
let passes = 0;
const dit = (ok, quoi, detail = '') => {
  if (ok) passes += 1;
  else echecs += 1;
  console.log(`${ok ? 'OK   ' : 'ECHEC'} ${quoi}${detail ? ` — ${detail}` : ''}`);
};

// ═══════════════════════════════════════════════════ 1. LA LOGIQUE, A LA MAIN
console.log('═══ 1. La logique de la fenetre.');

{
  const t = new Tendance(5);
  // Fenetre pas pleine : on ne conclut pas. Conclure sur deux echanges serait
  // la facon la plus simple d entrer sur du bruit.
  t.echange('BUY', 60);
  t.echange('BUY', 60);
  const l = t.lire(5, 80, 61);
  dit(l.direction === 'NEUTRE', 'une fenetre incomplete rend NEUTRE', l.pourquoi);
}

{
  const t = new Tendance(5);
  for (let i = 0; i < 5; i += 1) t.echange('BUY', 60);
  // 100 % d achats ET l ask monte de 60 a 62.
  const l = t.lire(5, 80, 62);
  dit(l.direction === 'HAUSSIERE', '5 achats agressifs et un ask qui monte = HAUSSIERE', l.pourquoi);
  dit(l.deriveAskCents === 2, 'la derive de l ask est mesuree', `${l.deriveAskCents} cent(s)`);
}

{
  const t = new Tendance(5);
  for (let i = 0; i < 5; i += 1) t.echange('BUY', 60);
  // 🔴 LA PORTE QUI COMPTE : pression maximale, mais l ask n a PAS bouge. Le
  // flux porte 82 % d achats en marche ordinaire : sans cette seconde
  // condition, le bot entrerait en permanence.
  const l = t.lire(5, 80, 60);
  dit(l.direction === 'NEUTRE', '100 % d achats mais un ask IMMOBILE reste NEUTRE', l.pourquoi);
}

{
  const t = new Tendance(5);
  for (let i = 0; i < 5; i += 1) t.echange('SELL', 60);
  const l = t.lire(5, 80, 58);
  dit(l.direction === 'BAISSIERE', '5 ventes agressives et un ask qui baisse = BAISSIERE', l.pourquoi);
}

{
  const t = new Tendance(10);
  for (let i = 0; i < 8; i += 1) t.echange('BUY', 60);
  for (let i = 0; i < 2; i += 1) t.echange('SELL', 60);
  dit(t.lire(10, 85, 62).direction === 'NEUTRE', '80 % d achats sous un seuil de 85 % reste NEUTRE', '80 < 85');
  dit(t.lire(10, 75, 62).direction === 'HAUSSIERE', 'mais passe HAUSSIERE a un seuil de 75 %', '80 >= 75');
}

{
  const t = new Tendance(4);
  dit(t.echange('MAKER', 60) === false, 'une cote illisible est REFUSEE, pas comptee comme une vente');
  dit(t.lire(4, 80, 61).echanges === 0, 'et elle n entre pas dans la fenetre');
}

// ═══════════════════════════════════════════════ 2. LE REJEU SUR DES TRAMES
console.log('');
console.log('═══ 2. Le rejeu sur les trames reelles. C est lui qui prouve que');
console.log('       `side` est la cote du TAKER et que rien n est inverse.');

const chemin =
  process.env.TRAMES ??
  (existsSync('donnees')
    ? readdirSync('donnees')
        .filter((f) => f.startsWith('brut-') && f.endsWith('.jsonl'))
        .map((f) => `donnees/${f}`)[0]
    : undefined);

if (chemin === undefined || !existsSync(chemin)) {
  console.log(`⚠️  aucune trame enregistree trouvee (ni TRAMES=, ni donnees/brut-*.jsonl).`);
  console.log(`    La partie 1 a tourne ; le rejeu est SAUTE — et il n a donc rien prouve.`);
  console.log(`    Pour l enregistrer : npm run enregistrer`);
} else {
  const haut = new Map(); // asset -> [bid, ask]
  const score = { buyAuAsk: 0, buyAuBid: 0, sellAuBid: 0, sellAuAsk: 0, autre: 0 };
  let trames = 0;
  let echangesVus = 0;

  // On lit par morceaux : le fichier fait des dizaines de Mo.
  const brut = readFileSync(chemin, 'utf8');
  for (const ligne of brut.split('\n')) {
    if (!ligne) continue;
    let env;
    try {
      env = JSON.parse(ligne);
    } catch {
      continue;
    }
    let lot;
    try {
      lot = JSON.parse(env.brut);
    } catch {
      continue;
    }
    for (const ev of Array.isArray(lot) ? lot : [lot]) {
      if (ev === null || typeof ev !== 'object') continue;
      trames += 1;
      if (ev.event_type === 'book' && Array.isArray(ev.bids) && Array.isArray(ev.asks)) {
        const bids = ev.bids.map((x) => Number(x.price)).filter(Number.isFinite);
        const asks = ev.asks.map((x) => Number(x.price)).filter(Number.isFinite);
        if (bids.length && asks.length) haut.set(ev.asset_id, [Math.max(...bids), Math.min(...asks)]);
      } else if (ev.event_type === 'price_change' && Array.isArray(ev.price_changes)) {
        for (const c of ev.price_changes) {
          const b = Number(c.best_bid);
          const a = Number(c.best_ask);
          if (Number.isFinite(b) && Number.isFinite(a)) haut.set(c.asset_id, [b, a]);
        }
      } else if (ev.event_type === 'last_trade_price') {
        const h = haut.get(ev.asset_id);
        const prix = Number(ev.price);
        if (h === undefined || !Number.isFinite(prix)) continue;
        echangesVus += 1;
        const [bid, ask] = h;
        const cote = String(ev.side).toUpperCase();
        const proche = (x, y) => Math.abs(x - y) < 1e-9;
        if (cote === 'BUY' && proche(prix, ask)) score.buyAuAsk += 1;
        else if (cote === 'BUY' && proche(prix, bid)) score.buyAuBid += 1;
        else if (cote === 'SELL' && proche(prix, bid)) score.sellAuBid += 1;
        else if (cote === 'SELL' && proche(prix, ask)) score.sellAuAsk += 1;
        else score.autre += 1;
      }
    }
  }

  console.log(`  ${chemin} : ${trames} trames, ${echangesVus} echanges confrontes au carnet`);
  console.log(`  BUY  au ASK ${score.buyAuAsk}   BUY  au bid ${score.buyAuBid}`);
  console.log(`  SELL au BID ${score.sellAuBid}   SELL au ask ${score.sellAuAsk}`);
  console.log(`  entre les deux (carnet perime) ${score.autre}`);

  const buyTranches = score.buyAuAsk + score.buyAuBid;
  const sellTranches = score.sellAuBid + score.sellAuAsk;
  dit(buyTranches >= 20, 'assez d achats tranches pour conclure', `${buyTranches}`);
  dit(sellTranches >= 10, 'assez de ventes tranchees pour conclure', `${sellTranches}`);
  // 🔴 LA PORTE : un `BUY` se traite au ASK. Si ce rapport s inverse, c est
  // que `side` designe le maker et que toute la detection est a l envers.
  dit(
    buyTranches > 0 && score.buyAuAsk / buyTranches > 0.9,
    'un `BUY` se traite AU ASK : `side` est bien la cote du TAKER',
    `${((score.buyAuAsk / Math.max(1, buyTranches)) * 100).toFixed(1)} %`,
  );
  dit(
    sellTranches > 0 && score.sellAuBid / sellTranches > 0.9,
    'et un `SELL` se traite AU BID',
    `${((score.sellAuBid / Math.max(1, sellTranches)) * 100).toFixed(1)} %`,
  );
}

console.log('');
console.log(`${echecs === 0 ? '🟢' : '🔴'} ${passes} assertion(s) vraie(s), ${echecs} echec(s).`);
if (echecs > 0) {
  console.log('');
  console.log('🔴 SI LA DERNIERE PORTE EST ROUGE, LA TENDANCE EST INVERSEE : le bot');
  console.log('   acheterait quand le marche vend. Ne pas armer SEUIL_TENDANCE.');
}
process.exit(echecs === 0 ? 0 : 1);
