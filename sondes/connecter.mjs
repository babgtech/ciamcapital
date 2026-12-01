// Connecte le compte Polymarket et derive ses identifiants CLOB. NE PASSE AUCUN ORDRE.
//
//   node sondes/connecter.mjs
//
// Lit .env (POLYMARKET_PRIVATE_KEY, POLYMARKET_WALLET), ouvre un client,
// verifie l identite resolue, releve les approbations manquantes, puis ECRIT
// les trois identifiants CLOB dans .env.
//
// 🔴 Ce script n affiche JAMAIS la cle privee ni les identifiants derives.
// Tout ce qui sort du terminal est publiable.
import { readFileSync, writeFileSync, existsSync, chmodSync } from 'node:fs';
import { createSecureClient, WalletType } from '@polymarket/client';
import { privateKey } from '@polymarket/client/viem';

const CHEMIN_ENV = new URL('../.env', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const L = (...a) => console.log(...a);

if (!existsSync(CHEMIN_ENV)) {
  L('Aucun .env. Copier .env.example en .env et le remplir :');
  L('  cp .env.example .env');
  process.exit(1);
}
process.loadEnvFile(CHEMIN_ENV);

const cle = process.env.POLYMARKET_PRIVATE_KEY;
const portefeuille = process.env.POLYMARKET_WALLET;

if (!cle || !/^0x[0-9a-fA-F]{64}$/.test(cle)) {
  L('POLYMARKET_PRIVATE_KEY absente ou malformee (attendu : 0x + 64 hexa).');
  L('polymarket.com -> Compte -> Exporter la cle privee.');
  process.exit(1);
}
if (!portefeuille || !/^0x[0-9a-fA-F]{40}$/.test(portefeuille)) {
  L('POLYMARKET_WALLET absente ou malformee (attendu : 0x + 40 hexa).');
  process.exit(1);
}

L('ouverture du client (aucun ordre ne sera passe)...');
const client = await createSecureClient({
  signer: privateKey(cle),
  wallet: portefeuille,
});

// ------------------------------------------------------------- 1. identite
const a = client.account;
const genres = { [WalletType.EOA]: 'EOA', [WalletType.POLY_PROXY]: 'POLY_PROXY', [WalletType.GNOSIS_SAFE]: 'GNOSIS_SAFE', [WalletType.DEPOSIT_WALLET]: 'DEPOSIT_WALLET' };
L('\n== IDENTITE RESOLUE ==');
L(`  signataire  : ${a.signer}`);
L(`  rapport     : ${a.signerType}`);
L(`  portefeuille: ${a.wallet}`);
L(`  type        : ${genres[a.walletType] ?? a.walletType} (${a.walletType})`);

// 🔴 LA PORTE. Ne JAMAIS la poser sur `a.wallet === portefeuille` : le SDK
// recopie l adresse qu on lui donne, cette comparaison compare l entree a
// elle-meme et passe au vert sur n importe quelle cle (mesure le 01/12/2026).
//
// Le SDK classe par DERIVATION D ADRESSE depuis le signataire, sans aucun
// appel a la chaine. Quand rien ne correspond il retombe en silence sur
// { signerType: SESSION_KEY, walletType: DEPOSIT_WALLET }. C est CE repli
// qu il faut refuser : il signifie « cette cle ne controle pas ce compte ».
if (a.signerType !== 'OWNER') {
  L(`\n🔴 ARRET : le SDK classe le signataire en "${a.signerType}", pas OWNER.`);
  L('   C est son repli muet : la cle privee ne controle PAS ce portefeuille.');
  L('   Rien n a ete ecrit.');
  process.exit(2);
}
if (a.walletType !== WalletType.POLY_PROXY) {
  L(`\n🔴 ARRET : type attendu POLY_PROXY, obtenu ${genres[a.walletType] ?? a.walletType}.`);
  L('   Rien n a ete ecrit.');
  process.exit(2);
}
L('  -> OWNER sur un POLY_PROXY : la cle controle bien ce compte.');

// Second temoin, independant du SDK : la chaine elle-meme. Un Proxy Wallet
// Polymarket est un minimal proxy EIP-1167 de 45 octets.
const rpcUrl = process.env.POLYGON_RPC ?? 'https://polygon.drpc.org';
const r = await fetch(rpcUrl, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getCode', params: [portefeuille, 'latest'] }),
});
const code = (await r.json()).result ?? '0x';
const mini = /^0x363d3d373d3d3d363d73([0-9a-f]{40})5af43d82803e903d91602b57fd5bf3$/.exec(code);
if (!mini) {
  L(`\n🔴 ARRET : ${portefeuille} n est pas un minimal proxy EIP-1167 (${(code.length - 2) / 2} octets).`);
  L('   Le SDK et la chaine se contredisent. Rien n a ete ecrit.');
  process.exit(2);
}
L(`  -> chaine : minimal proxy EIP-1167 vers 0x${mini[1]}`);

// --------------------------------------------------- 2. les approbations
//
// 🔴 `isFullyApproved` du SDK couvre TOUS les parcours Polymarket, perps
// compris. Sur ce compte il rend false pour une seule raison : le pUSD n est
// pas approuve a `perpsDepositContract` (0xDCa4af75...17d2). Appeler
// `setupTradingApprovals()` donnerait une autorisation ILLIMITEE sur tout le
// solde a un contrat qu on n utilise pas. NE PAS LE FAIRE.
// Le verdict qui compte est celui de `sondes/sonde-approbations.mjs`, qui lit
// la chaine et ne regarde que les contrats du CLOB.
L('\n== APPROBATIONS (verdict du SDK, a lire avec precaution) ==');
try {
  const et = await client.fetchTradingApprovalsState();
  if (et.isFullyApproved) L('  🟢 le SDK les dit completes.');
  else {
    const reste = (et.missing?.erc20 ?? []).map((x) => x.spenderAddress);
    const quePerps = reste.length === 1 && reste[0]?.toLowerCase() === '0xdca4af75705dbb50f62437045aff9921947917d2'
      && (et.missing?.erc1155 ?? []).length === 0;
    if (quePerps) {
      L('  ⚪ incompletes pour les PERPS uniquement — sans effet sur le CLOB.');
      L('     Ne PAS appeler setupTradingApprovals() : autorisation illimitee');
      L('     du solde a un contrat que nous n utilisons pas.');
    } else {
      L('  🔴 incompletes au-dela des perps. Manquant :');
      // Les montants sont des BigInt : JSON.stringify leve sans ce remplaceur.
      L(`     ${JSON.stringify(et.missing, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 2)}`);
    }
  }
  L('  -> verdict utile : node sondes/sonde-approbations.mjs');
} catch (e) {
  L(`  (illisible : ${e?.message ?? e})`);
}

// ------------------------------------------ 3. les identifiants, dans .env
const id = client.credentials;
if (!id?.key || !id?.secret || !id?.passphrase) {
  L('\n🔴 Le client n a pas rendu d identifiants CLOB exploitables. Rien ecrit.');
  process.exit(3);
}

let texte = readFileSync(CHEMIN_ENV, 'utf8');
const finLigne = texte.includes('\r\n') ? '\r\n' : '\n';
const poser = (nom, valeur) => {
  const ligne = `${nom}=${valeur}`;
  const motif = new RegExp(`^${nom}=.*$`, 'm');
  texte = motif.test(texte) ? texte.replace(motif, ligne) : texte.replace(/\s*$/, finLigne + ligne + finLigne);
};
poser('POLYMARKET_CLOB_API_KEY', id.key);
poser('POLYMARKET_CLOB_SECRET', id.secret);
poser('POLYMARKET_CLOB_PASSPHRASE', id.passphrase);
writeFileSync(CHEMIN_ENV, texte);
try { chmodSync(CHEMIN_ENV, 0o600); } catch { /* sans effet sous Windows */ }

L('\n== IDENTIFIANTS CLOB ==');
L(`  🟢 ecrits dans .env (cle ...${id.key.slice(-4)}, non affichee)`);

// Derniere porte : des identifiants ECRITS ne sont pas des identifiants QUI
// MARCHENT. On les eprouve par une lecture authentifiee L2 (signature HMAC),
// la meme que le bot fera en boucle. Toujours aucun ordre.
L('\n== EPREUVE DES IDENTIFIANTS (lecture seule) ==');
try {
  const page = await client.listOpenOrders({ pageSize: 10 }).firstPage();
  const valeur = await client.fetchPortfolioValue();
  L(`  🟢 auth L2 acceptee — ${page.items.length} ordre(s) ouvert(s)`);
  L(`  🟢 valeur du portefeuille : ${valeur.value}`);
} catch (e) {
  L(`  🔴 auth L2 REFUSEE : ${e?.message ?? e}`);
  L('     Les identifiants sont dans .env mais inexploitables.');
  process.exit(4);
}

client.close?.();
L('\nConnexion etablie et eprouvee. Aucun ordre passe.');
