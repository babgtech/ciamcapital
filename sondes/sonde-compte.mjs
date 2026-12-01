// Sonde un compte Polymarket EN LECTURE SEULE, a partir de sa seule adresse publique.
// Aucune cle, aucune signature, aucun ordre. Repond a trois questions :
//   1. quel TYPE de portefeuille (seul un Deposit Wallet accepte les Session Keys)
//   2. quels SOLDES (pUSD, USDC.e, USDC natif, POL)
//   3. quelles POSITIONS ouvertes
//
//   node sondes/sonde-compte.mjs 0x....
const RPC = process.env.POLYGON_RPC ?? 'https://polygon.drpc.org';
const DATA = 'https://data-api.polymarket.com/v2';
const RELAYER = 'https://relayer-v2.polymarket.com/v1';

// Adresses relevees sur docs.polymarket.com/resources/contracts (01/12/2026).
const DEPOSIT_WALLET_BEACON = '0x7a18edfe055488a3128f01f563e5b479d92ffc3a';
const JETONS = [
  { nom: 'pUSD    ', adr: '0xC011a7E12a19f7B1f670d46F03B03f3342E82DFB', dec: 6 },
  { nom: 'USDC.e  ', adr: '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174', dec: 6 },
  { nom: 'USDC nat', adr: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359', dec: 6 },
];
// Emplacements ERC-1967. Le slot "beacon" est ce qui identifie un Deposit Wallet.
const SLOT_BEACON = '0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50';
const SLOT_IMPL = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';

const L = (...a) => console.log(...a);

let rpcId = 0;
async function rpc(method, params) {
  const r = await fetch(RPC, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
  });
  const j = await r.json();
  if (j.error) throw new Error(`${method} -> ${JSON.stringify(j.error)}`);
  return j.result;
}

async function jget(url) {
  const t0 = Date.now();
  const r = await fetch(url, { headers: { accept: 'application/json' } });
  const ms = Date.now() - t0;
  let body = null;
  try { body = await r.json(); } catch { body = null; }
  return { ok: r.ok, code: r.status, ms, body };
}

/** Les 20 derniers octets d'un mot de 32, en adresse minuscule. Null si le mot est vide. */
function motEnAdresse(mot) {
  if (!mot || /^0x0*$/.test(mot)) return null;
  return '0x' + mot.slice(-40).toLowerCase();
}

function montant(hex, dec) {
  if (!hex || hex === '0x') return 0;
  return Number(BigInt(hex)) / 10 ** dec;
}

const adresse = process.argv[2];
if (!adresse || !/^0x[0-9a-fA-F]{40}$/.test(adresse)) {
  L('usage : node sondes/sonde-compte.mjs 0x<40 hexa>');
  L('(l adresse du portefeuille, menu profil de polymarket.com — publique)');
  process.exit(1);
}
const adr = adresse.toLowerCase();
L(`compte : ${adr}`);
L(`rpc    : ${RPC}`);

// ---------------------------------------------------------------- 1. le type
const code = await rpc('eth_getCode', [adr, 'latest']);
const octets = (code.length - 2) / 2;
const beacon = motEnAdresse(await rpc('eth_getStorageAt', [adr, SLOT_BEACON, 'latest']));
const impl = motEnAdresse(await rpc('eth_getStorageAt', [adr, SLOT_IMPL, 'latest']));
const slot0 = motEnAdresse(await rpc('eth_getStorageAt', [adr, '0x0', 'latest']));

L('\n== TYPE DE PORTEFEUILLE ==');
L(`  code deploye : ${octets} octets`);
L(`  slot beacon  : ${beacon ?? '(vide)'}`);
L(`  slot impl    : ${impl ?? '(vide)'}`);
L(`  slot 0       : ${slot0 ?? '(vide)'}`);

let type;
if (octets === 0) type = { n: 0, nom: 'EOA', sessionKeys: false };
else if (beacon === DEPOSIT_WALLET_BEACON) type = { n: 3, nom: 'DEPOSIT_WALLET', sessionKeys: true };
else if (beacon) type = { n: 3, nom: `beacon INCONNU (${beacon})`, sessionKeys: false };
else if (slot0) type = { n: 2, nom: 'GNOSIS_SAFE (signataire externe)', sessionKeys: false };
else type = { n: 1, nom: 'POLY_PROXY (Magic Link / Google)', sessionKeys: false };

L(`  -> ${type.nom}  (walletType = ${type.n})`);
L(`  -> Session Keys : ${type.sessionKeys ? 'OUI' : 'NON — il faudra la cle maitresse'}`);

// Le relayer ne connait que les Deposit Wallets : second temoin, independant du bytecode.
const par = await jget(`${RELAYER}/account/transactions/params?address=${adr}&type=WALLET`);
L(`  relayer /account/transactions/params : ${par.code} ${JSON.stringify(par.body)}`);

// ------------------------------------------------------------- 2. les soldes
L('\n== SOLDES ==');
const pol = await rpc('eth_getBalance', [adr, 'latest']);
L(`  POL     : ${(Number(BigInt(pol)) / 1e18).toFixed(6)}  (gaz — inutile si tout passe par le relayer)`);
for (const j of JETONS) {
  // balanceOf(address) = 0x70a08231
  const brut = await rpc('eth_call', [{ to: j.adr, data: '0x70a08231000000000000000000000000' + adr.slice(2) }, 'latest']);
  L(`  ${j.nom}: ${montant(brut, j.dec).toFixed(6)}`);
}

// ---------------------------------------------------------- 3. les positions
// ATTENTION : /positions ne rend que les jambes encore DETENUES. Les gagnantes
// deja rachetees en sont absentes — en sommer les pertes donne un faux bilan.
// Le vrai bilan est dans /user-stats, et nulle part ailleurs.
L('\n== POSITIONS ENCORE DETENUES ==');
const pos = await jget(`${DATA}/positions?user=${adr}&limit=500`);
const lignes = Array.isArray(pos.body?.data) ? pos.body.data : [];
if (!pos.ok) L(`  (data-api ${pos.code}) ${JSON.stringify(pos.body).slice(0, 200)}`);
else if (lignes.length === 0) L('  aucune');
else {
  const parEtat = {};
  let valeur = 0;
  for (const p of lignes) {
    parEtat[p.status] = (parEtat[p.status] ?? 0) + 1;
    valeur += Number(p.current_value ?? 0);
  }
  L(`  ${lignes.length} lignes  ${JSON.stringify(parEtat)}`);
  L(`  valeur courante : ${valeur.toFixed(2)} $`);
  const aRacheter = lignes.filter((p) => p.redeemable && Number(p.current_value) > 0);
  if (aRacheter.length) L(`  🟢 ${aRacheter.length} a RACHETER (gain non encaisse)`);
}

// --------------------------------------------------------- 4. le vrai bilan
L('\n== BILAN (user-stats) ==');
const st = await jget(`${DATA}/user-stats?user=${adr}`);
const s = st.body?.data;
if (!s) L(`  (indisponible : ${st.code})`);
else {
  const p = s.all_time_pnl ?? {};
  const eur = (x) => Number(x ?? 0).toFixed(2).padStart(12);
  L(`  inscrit le     : ${new Date(s.join_date * 1000).toISOString().slice(0, 10)}`);
  L(`  marches traites: ${s.trades}   echanges : ${p.trade_count}`);
  L(`  volume         : ${eur(p.volume_usdc)} USDC`);
  L(`  pnl REALISE    : ${eur(p.realized_pnl)}`);
  L(`  non realise    : ${eur(p.unrealized_pnl)}`);
  L(`  plus gros gain : ${eur(s.biggest_win)}`);
  L(`  frais preleves : ${eur(p.fees)}`);
  L(`  frais rembourses:${eur(p.fees_refunded)}`);
  L(`  frais NETS     : ${eur(p.fees_paid)}`);
  L(`  rabais maker   : ${eur(p.maker_rebate)}   rabais taker : ${eur(p.taker_rebate)}`);
}

L('\n(aucun ordre passe, aucune cle lue)');
