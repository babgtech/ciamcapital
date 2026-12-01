// Prouve que l authentification du compte marche ICI — sur ce poste, dans un
// conteneur, sur le VPS, n importe ou. LECTURE SEULE INTEGRALE : n ecrit aucun
// fichier, ne passe aucun ordre, et n affiche aucun secret.
//
//   node sondes/verifier-compte.mjs
//
// Lit l environnement (POLYMARKET_WALLET, POLYMARKET_PRIVATE_KEY, et si elles
// sont presentes POLYMARKET_CLOB_*). Sort 0 si tout tient, non-zero sinon.
//
// Difference avec `connecter.mjs` : celui-la DERIVE et ECRIT les identifiants
// dans .env. Celui-ci ne fait que verifier. C est donc lui qu on met dans un
// conteneur, et lui qui servira de porte au demarrage du passeur d ordres.
import { createSecureClient, WalletType } from '@polymarket/client';
import { privateKey } from '@polymarket/client/viem';

const L = (...a) => console.log(...a);
const GENRES = {
  [WalletType.EOA]: 'EOA',
  [WalletType.POLY_PROXY]: 'POLY_PROXY',
  [WalletType.GNOSIS_SAFE]: 'GNOSIS_SAFE',
  [WalletType.DEPOSIT_WALLET]: 'DEPOSIT_WALLET',
};
/** Le type attendu pour ce compte. Tout autre valeur est une anomalie. */
const ATTENDU = WalletType.POLY_PROXY;
/** Implementation du minimal proxy Polymarket, relevee sur la chaine. */
const IMPL = '0x44e999d5c2f66ef0861317f9a4805ac2e90aeb4f';

const cle = process.env.POLYMARKET_PRIVATE_KEY;
const portefeuille = process.env.POLYMARKET_WALLET;
const rpcUrl = process.env.POLYGON_RPC ?? 'https://polygon.drpc.org';

const echec = (code, ...quoi) => {
  L('🔴', ...quoi);
  process.exit(code);
};

if (!cle || !/^0x[0-9a-fA-F]{64}$/.test(cle)) echec(1, 'POLYMARKET_PRIVATE_KEY absente ou malformee.');
if (!portefeuille || !/^0x[0-9a-fA-F]{40}$/.test(portefeuille)) echec(1, 'POLYMARKET_WALLET absente ou malformee.');

// Les identifiants CLOB sont facultatifs : absents, le SDK les derive en
// memoire. Presents, on les passe — ce qui EPROUVE ceux qui sont stockes.
const k = process.env.POLYMARKET_CLOB_API_KEY;
const s = process.env.POLYMARKET_CLOB_SECRET;
const p = process.env.POLYMARKET_CLOB_PASSPHRASE;
const stockees = Boolean(k && s && p);

L(`portefeuille  : ${portefeuille}`);
L(`identifiants  : ${stockees ? 'pris dans l environnement' : 'absents -> derives en memoire'}`);

const client = await createSecureClient({
  signer: privateKey(cle),
  wallet: portefeuille,
  ...(stockees ? { credentials: { key: k, secret: s, passphrase: p } } : {}),
});

const a = client.account;
L(`signataire    : ${a.signer}`);
L(`rapport       : ${a.signerType}`);
L(`type          : ${GENRES[a.walletType] ?? a.walletType} (${a.walletType})`);

// 🔴 Porte 1. Le SDK classe par DERIVATION D ADRESSE, sans appeler la chaine,
// et retombe en silence sur SESSION_KEY/DEPOSIT_WALLET quand rien ne
// correspond. Ne JAMAIS poser la porte sur `a.wallet === portefeuille` : le
// SDK recopie l entree, cette comparaison se compare a elle-meme.
if (a.signerType !== 'OWNER') echec(2, `repli muet du SDK : signerType="${a.signerType}". La cle ne controle pas ce compte.`);
if (a.walletType !== ATTENDU) echec(2, `type inattendu : ${GENRES[a.walletType] ?? a.walletType}.`);

// 🔴 Porte 2, hors SDK : la chaine elle-meme.
const r = await fetch(rpcUrl, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getCode', params: [portefeuille, 'latest'] }),
});
const code = (await r.json())?.result ?? '0x';
const mini = /^0x363d3d373d3d3d363d73([0-9a-f]{40})5af43d82803e903d91602b57fd5bf3$/.exec(code);
if (!mini) echec(2, `${portefeuille} n est pas un minimal proxy EIP-1167 (${(code.length - 2) / 2} octets).`);
if (`0x${mini[1]}` !== IMPL) echec(2, `implementation inattendue : 0x${mini[1]} au lieu de ${IMPL}.`);
L(`chaine        : minimal proxy EIP-1167 vers ${IMPL}`);

// 🔴 Porte 3. Des identifiants presents ne sont pas des identifiants qui
// marchent : on signe une requete L2 reelle.
let valeur;
let ordres;
try {
  ordres = (await client.listOpenOrders({ pageSize: 10 }).firstPage()).items.length;
  valeur = (await client.fetchPortfolioValue()).value;
} catch (e) {
  echec(3, `auth L2 refusee : ${e?.message ?? e}`);
}
L(`auth L2       : acceptee — ${ordres} ordre(s) ouvert(s), valeur ${valeur}`);

client.close?.();
L('\n🟢 Tout tient. Aucun ordre passe, aucun fichier ecrit.');
