// Les approbations qui concernent LE CLOB, et elles seules.
//
//   node sondes/sonde-approbations.mjs [0x<portefeuille>]
//
// Pourquoi cette sonde existe : `client.fetchTradingApprovalsState()` rend
// isFullyApproved=false tant que le pUSD n est pas approuve au contrat de depot
// des PERPS (0xDCa4af75...17d2, `perpsDepositContract` du SDK). Suivre son
// `setupTradingApprovals()` donnerait une autorisation ILLIMITEE sur tout le
// solde a un contrat qu on n utilise pas. On regarde donc la chaine nous-memes.
const RPC = process.env.POLYGON_RPC ?? 'https://polygon.drpc.org';
const PUSD = '0xC011a7E12a19f7B1f670d46F03B03f3342E82DFB';
const CTF = '0x4D97DCd97eC945f40cF65F87097ACe5EA0476045';
const MAX = (1n << 256n) - 1n;

// EXIGES pour un ordre limite sur un marche binaire du CLOB — nos btc-updown-5m
// portent negRisk=false, donc c est le CTF Exchange qui execute.
const EXIGES = [
  ['CTF Exchange', '0xE111180000d2663C0091e4f400237545B87B996B'],
  ['Neg Risk CTF Exchange', '0xe2222d279d744050d28e00520010520000310F59'],
  ['Neg Risk Adapter', '0xd91E80cF2E7be2e162c6513ceD06f1dD0dA35296'],
  ['CtfCollateralAdapter', '0xAdA100Db00Ca00073811820692005400218FcE1f'],
];
// La pile « Poly v2 » sert aux combos et aux positions combinatoires. On ne
// s en sert pas : son absence ne bloque AUCUN ordre d ensemble complet.
const FACULTATIFS = [
  ['ExchangeV3 Poly v2', '0xe3333700cA9d93003F00f0F71f8515005F6c00Aa'],
  ['Router Poly v2', '0x12121212006e4CD160D18e3f00711DA5c3372600'],
  ['PositionManager Poly v2', '0x006F54F7f9A22e0000CC2AB60031000000ae9fEF'],
];
const DEPENSIERS = [...EXIGES, ...FACULTATIFS];
// Pour comparaison : celui que le SDK reclame et qu on ne veut PAS approuver.
const PERPS = ['perpsDepositContract (PERPS — hors sujet)', '0xDCa4af75705dbB50f62437045afF9921947917d2'];

const L = (...a) => console.log(...a);
let n = 0;
async function rpc(method, params) {
  const r = await fetch(RPC, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++n, method, params }),
  });
  const j = await r.json();
  if (j.error) throw new Error(JSON.stringify(j.error));
  return j.result;
}
const mot = (a) => a.toLowerCase().replace(/^0x/, '').padStart(64, '0');

/** allowance(proprietaire, depensier) — selecteur 0xdd62ed3e */
const permission = async (jeton, proprio, dep) =>
  BigInt(await rpc('eth_call', [{ to: jeton, data: '0xdd62ed3e' + mot(proprio) + mot(dep) }, 'latest']));

/** isApprovedForAll(compte, operateur) — selecteur 0xe985e9c5 */
const approuveTout = async (proprio, op) =>
  BigInt(await rpc('eth_call', [{ to: CTF, data: '0xe985e9c5' + mot(proprio) + mot(op) }, 'latest'])) === 1n;

let adr = process.argv[2];
if (!adr) {
  try { process.loadEnvFile(new URL('../.env', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')); } catch { /* pas de .env */ }
  adr = process.env.POLYMARKET_WALLET;
}
if (!adr || !/^0x[0-9a-fA-F]{40}$/.test(adr)) {
  L('usage : node sondes/sonde-approbations.mjs 0x<40 hexa>   (ou POLYMARKET_WALLET dans .env)');
  process.exit(1);
}
L(`portefeuille : ${adr}\n`);

const lisible = (v) => (v === MAX ? 'ILLIMITEE' : v === 0n ? 'aucune' : `${(Number(v) / 1e6).toFixed(2)} pUSD`);

const manquants = [];

L('== pUSD : qui peut le depenser ==');
for (const [nom, dep] of DEPENSIERS) {
  const v = await permission(PUSD, adr, dep);
  const requis = EXIGES.some(([, a]) => a === dep);
  const ok = v > 0n;
  if (requis && !ok) manquants.push(`pUSD -> ${nom}`);
  L(`  ${ok ? '🟢' : requis ? '🔴' : '⚪'} ${nom.padEnd(26)} ${lisible(v)}${requis ? '' : '   (facultatif)'}`);
}
const vPerps = await permission(PUSD, adr, PERPS[1]);
L(`  ${vPerps === 0n ? '⚪' : '⚠️ '} ${PERPS[0]} ${lisible(vPerps)}`);
if (vPerps > 0n) L('     ⚠️  une autorisation sur le contrat PERPS expose le solde a un parcours qu on n utilise pas.');

L('\n== jetons d issue (ERC-1155) : qui peut les transferer ==');
for (const [nom, dep] of DEPENSIERS) {
  const ok = await approuveTout(adr, dep);
  const requis = EXIGES.some(([, a]) => a === dep);
  if (requis && !ok) manquants.push(`ERC-1155 -> ${nom}`);
  L(`  ${ok ? '🟢' : requis ? '🔴' : '⚪'} ${nom.padEnd(26)} ${ok ? 'approuve' : 'non approuve'}${requis ? '' : '   (facultatif)'}`);
}

L('');
if (manquants.length === 0) {
  L('-> 🟢 CLOB : toutes les approbations EXIGEES sont en place. Un ordre limite');
  L('   sur un marche binaire peut etre passe. Les lignes blanches sont la pile');
  L('   « Poly v2 » (combos) : inutile ici, et ne pas l approuver sans raison.');
} else {
  L('-> 🔴 CLOB : il manque des approbations EXIGEES :');
  for (const m of manquants) L(`     ${m}`);
}
L('   (aucune transaction envoyee : cette sonde ne fait que lire)');
