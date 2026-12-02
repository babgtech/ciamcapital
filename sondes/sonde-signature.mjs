// Mesure la SIGNATURE d un ordre limite, et la latence du chemin d ANNULATION.
//
//   node --env-file=.env sondes/sonde-signature.mjs
//
// 🔴 AUCUN ORDRE N EST POSTE. `createLimitOrder` SIGNE sans envoyer : c est
// exactement ce qui rend la milliseconde atteignable. Cette sonde le prouve et
// le chiffre.
//
// La question qu elle tranche : signer coute-t-il un aller-retour reseau ?
//   - Si OUI, il faut PRE-SIGNER un stock d ordres a l avance, sinon chaque
//     pose paie 80 ms (ce poste) ou 32 ms (le VPS) avant meme de partir.
//   - Si NON, on signe au moment de poser et le code est bien plus simple.
// On ne le devine pas : on le mesure, a froid puis a chaud.
//
// Et elle mesure `cancelMarketOrders`, qui est la DEFENSE contre le risque de
// jambe : la vitesse a retirer nos cotations decide de ce qu une jambe seule
// coute. 🔴 Elle ne l appelle QUE si le compte n a aucun ordre ouvert — sur un
// compte qui en a, ce serait une annulation reelle, pas une mesure.

// ⚠️ `OrderSide` vient de `@polymarket/client`, PAS de `@polymarket/bindings` :
// ce dernier n est qu une dependance TRANSITIVE, absente du package.json. En
// l important directement, la sonde marche sur ce poste et casserait sur une
// machine ou npm l aurait dedupliquee ailleurs.
import { createSecureClient, WalletType, OrderSide } from '@polymarket/client';
import { privateKey } from '@polymarket/client/viem';

const GAMMA = 'https://gamma-api.polymarket.com';
const CLOB = 'https://clob.polymarket.com';
const PAS = 300;
const TIRS = 12;

const L = (...a) => console.log(...a);
const ms = (x) => `${x.toFixed(1)} ms`;

function stats(echantillons) {
  const t = [...echantillons].sort((a, b) => a - b);
  return {
    min: t[0] ?? 0,
    median: t[Math.floor(t.length / 2)] ?? 0,
    max: t.at(-1) ?? 0,
    moy: t.reduce((a, b) => a + b, 0) / (t.length || 1),
  };
}
const dire = (nom, e) => {
  const s = stats(e);
  L(`  ${nom.padEnd(26)} median ${ms(s.median).padStart(10)}  (min ${ms(s.min)}, max ${ms(s.max)}, moy ${ms(s.moy)})`);
};

async function jget(url) {
  const r = await fetch(url, { headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error(`${r.status} sur ${url}`);
  return r.json();
}

/** Le slug est DETERMINISTE : btc-updown-5m-<fin unix>, bornes de 300 s. */
async function marcheVivant() {
  const maintenant = Number(await jget(`${CLOB}/time`));
  for (let i = 0; i <= 5; i++) {
    const fin = (Math.floor(maintenant / PAS) + i) * PAS;
    let ev;
    try {
      ev = (await jget(`${GAMMA}/events?slug=btc-updown-5m-${fin}`))?.[0];
    } catch {
      continue;
    }
    const m = ev?.markets?.[0];
    if (!m?.clobTokenIds || m.acceptingOrders !== true) continue;
    const jetons = JSON.parse(m.clobTokenIds);
    if (!Array.isArray(jetons) || jetons.length !== 2) continue;
    return { slug: `btc-updown-5m-${fin}`, jetons, resteS: fin - maintenant };
  }
  throw new Error('aucun marche 5 minutes ouvert aux ordres');
}

// ------------------------------------------------------------- 1. le client

const cle = process.env.POLYMARKET_PRIVATE_KEY;
const portefeuille = process.env.POLYMARKET_WALLET;
if (!/^0x[0-9a-fA-F]{64}$/.test(cle ?? '')) {
  L('POLYMARKET_PRIVATE_KEY absente ou malformee. Lancer avec --env-file=.env');
  process.exit(1);
}

const k = process.env.POLYMARKET_CLOB_API_KEY;
const s = process.env.POLYMARKET_CLOB_SECRET;
const p = process.env.POLYMARKET_CLOB_PASSPHRASE;
const t0 = performance.now();
const client = await createSecureClient(
  k && s && p
    ? { signer: privateKey(cle), wallet: portefeuille, credentials: { key: k, secret: s, passphrase: p } }
    : { signer: privateKey(cle), wallet: portefeuille },
);
L(`client ouvert en ${ms(performance.now() - t0)}`);

// 🔴 LA PORTE. Le SDK retombe en SILENCE sur { SESSION_KEY, DEPOSIT_WALLET }
// quand la cle ne controle pas le portefeuille — et `walletType` choisit le
// TYPE DE SIGNATURE des ordres. Une mauvaise cle ne leve pas : elle signe
// FAUX. Comparer `client.account.wallet` a l adresse demandee ne prouve rien
// (le SDK recopie l entree).
const a = client.account;
if (a.signerType !== 'OWNER' || a.walletType !== WalletType.POLY_PROXY) {
  L(`\n🔴 ARRET : ${a.signerType} sur type ${a.walletType} — attendu OWNER sur POLY_PROXY.`);
  L('   La cle ne controle pas ce portefeuille. Rien n a ete signe.');
  process.exit(2);
}
L(`identite : OWNER sur POLY_PROXY — la cle controle bien ce compte.`);

const marche = await marcheVivant();
L(`marche   : ${marche.slug} (fin dans ${marche.resteS} s)`);
const jeton = marche.jetons[0];

// -------------------------------------------- 2. le compte doit etre VIDE
//
// Condition pour mesurer l annulation sans rien annuler pour de vrai.
let ordresOuverts = null;
try {
  const page = await client.listOpenOrders().firstPage();
  ordresOuverts = page.items.length;
  L(`ordres ouverts sur le compte : ${ordresOuverts}`);
} catch (e) {
  L(`ordres ouverts : illisible (${e?.message ?? e})`);
}

// ------------------------------------------------- 3. signer, sans poster

L(`\n== SIGNATURE (${TIRS} tirs, AUCUN ordre poste) ==`);
const prix = 0.5;
const parts = 5;

const froid = [];
const chaud = [];
let exemple = null;
for (let i = 0; i < TIRS; i++) {
  const d = performance.now();
  const ordre = await client.createLimitOrder({
    assetId: jeton,
    price: prix,
    size: parts,
    side: OrderSide.BUY,
    // 🔴 TOUJOURS. Sans `postOnly`, un ordre qui croiserait le carnet nous
    // rend TAKER — et la marge taker est NEGATIVE (mesure : -1,05 cent).
    // Avec, la place le REFUSE en `post_only_would_cross`, ce qui est
    // exactement ce qu on veut : rien plutot qu une perte.
    postOnly: true,
  });
  const dt = performance.now() - d;
  if (i === 0) froid.push(dt);
  else chaud.push(dt);
  if (!exemple) exemple = ordre;
}

L(`  1er tir (a froid)          ${ms(froid[0] ?? 0)}`);
dire('tirs suivants (a chaud)', chaud);

const sChaud = stats(chaud);
// 🔴 Le verdict. Le seuil est la latence reseau vers la place depuis le VPS
// (32 ms mesure) : si signer coute moins que ca, signer n est PAS le goulot.
if (sChaud.median < 10) {
  L(`\n  🟢 La signature est LOCALE (${ms(sChaud.median)} median) : pas d aller-retour reseau.`);
  L(`     Pre-signer un stock n est donc PAS necessaire — on signe a la pose.`);
} else if (sChaud.median < 40) {
  L(`\n  ⚠️  ${ms(sChaud.median)} median : du meme ordre que l aller-retour vers la place.`);
  L(`     Signer a la pose DOUBLE le temps de pose. Pre-signer un stock.`);
} else {
  L(`\n  🔴 ${ms(sChaud.median)} median : signer coute plus que de poster.`);
  L(`     PRE-SIGNATURE OBLIGATOIRE, sinon la milliseconde est hors d atteinte.`);
}

L(`\n== L ORDRE SIGNE (rien n a ete envoye) ==`);
if (exemple) {
  // On n affiche ni la signature complete ni rien de reutilisable.
  L(`  tokenId       : ${String(exemple.tokenId).slice(0, 14)}… (${String(exemple.tokenId).length} chiffres)`);
  L(`  side          : ${exemple.side}`);
  L(`  makerAmount   : ${exemple.makerAmount}   (ce qu on donne, en unites de base)`);
  L(`  takerAmount   : ${exemple.takerAmount}   (ce qu on recoit : ${parts} parts)`);
  L(`  orderType     : ${exemple.orderType}`);
  L(`  signatureType : ${exemple.signatureType}  (POLY_PROXY attendu pour ce compte)`);
  L(`  expiration    : ${exemple.expiration}`);
  L(`  postOnly      : ${exemple.postOnly}`);
  L(`  salt          : ${String(exemple.salt).slice(0, 8)}…`);
  L(`  signature     : ${String(exemple.signature).slice(0, 10)}… (${String(exemple.signature).length} car.)`);

  // 🔴 Porte sur le montant. `makerAmount` doit valoir prix × parts en unites
  // de base (6 decimales) : 0,50 × 5 = 2,50 USDC = 2500000. Une erreur ici
  // enverrait un ordre au mauvais montant, et la signature la rendrait valide.
  const attendu = Math.round(prix * parts * 1e6);
  const vu = Number(exemple.makerAmount);
  L(`\n  montant attendu ${attendu} (= ${prix} × ${parts} × 1e6), signe ${vu} -> ${vu === attendu ? '🟢 concorde' : '🔴 NE CONCORDE PAS'}`);
  // 🔴 Et le salt doit CHANGER a chaque ordre : deux ordres de meme salt sont
  // le meme ordre pour la place, et le second serait rejete en silence.
  const second = await client.createLimitOrder({ assetId: jeton, price: prix, size: parts, side: OrderSide.BUY, postOnly: true });
  L(`  salt distinct d un tir a l autre -> ${String(second.salt) !== String(exemple.salt) ? '🟢 oui' : '🔴 NON, les ordres seraient confondus'}`);
}

// --------------------------------- 3bis. le cout a froid est-il PAR JETON ?
//
// 🔴 La question qui decide de l architecture. Le 1er tir coute ~100 fois le
// tir a chaud. Si ce cout est PAR JETON, chaque marche neuf le paie sur sa
// premiere pose — et les marches tournent toutes les 300 s, donc ca arrive
// huit fois par heure et par jambe. Il faudrait alors CHAUFFER chaque marche
// des sa decouverte, par un ordre signe qu on jette.
// Si le cout est par PROCESSUS, il est paye une fois et on l oublie.

L(`\n== LE COUT A FROID : PAR PROCESSUS, PAR MARCHE, OU PAR JETON ? ==`);
//
// 🔴 La question qui decide de l architecture, et la premiere mesure s est
// TROMPEE dessus. Le 1er tir coute ~100 fois le tir a chaud, et j avais
// conclu « par processus » apres n avoir essaye que la SECONDE JAMBE DU MEME
// MARCHE — qui etait rapide. Or `createLimitOrder` interroge
// `clob/markets-by-token/<id>` pour le tick et le negRisk : ce qui est mis en
// cache, c est le MARCHE. Les deux jambes le partagent, d ou la fausse
// conclusion. Il faut donc un SECOND MARCHE pour trancher.
//
// Si le cout est par marche, chaque marche neuf le paie sur sa premiere
// signature — et ils tournent toutes les 300 s.
const tir = async (j) => {
  const d = performance.now();
  await client.createLimitOrder({ assetId: j, price: prix, size: parts, side: OrderSide.BUY, postOnly: true });
  return performance.now() - d;
};

const memeMarche1 = await tir(marche.jetons[1]);
const memeMarche2 = await tir(marche.jetons[1]);
L(`  2e jambe du MEME marche, 1er tir  : ${ms(memeMarche1)}`);
L(`  2e jambe, tir suivant             : ${ms(memeMarche2)}`);

// Un AUTRE marche : la borne suivante, +300 s.
let autreMarche = null;
try {
  const suivant = (Math.floor(Number(await jget(`${CLOB}/time`)) / PAS) + 1) * PAS;
  const ev = (await jget(`${GAMMA}/events?slug=btc-updown-5m-${suivant}`))?.[0];
  const m = ev?.markets?.[0];
  if (m?.clobTokenIds) autreMarche = JSON.parse(m.clobTokenIds);
} catch { /* pas de marche suivant : on le dira */ }

if (!autreMarche) {
  L(`  🔴 AUTRE MARCHE INTROUVABLE : la question n est PAS tranchee par ce tir.`);
} else {
  const neuf1 = await tir(autreMarche[0]);
  const neuf2 = await tir(autreMarche[1]);
  L(`  1re jambe d un AUTRE marche       : ${ms(neuf1)}   <- la mesure qui tranche`);
  L(`  2e jambe de cet autre marche      : ${ms(neuf2)}`);
  // Un facteur 5 sur le median a chaud est sans ambiguite.
  if (neuf1 > sChaud.median * 5) {
    L(`\n  🔴 LE COUT EST PAR MARCHE (${ms(neuf1)} sur un marche jamais vu).`);
    L(`     Les marches tournant toutes les 300 s, la PREMIERE pose sur chaque`);
    L(`     marche neuf arriverait ${(neuf1 / sChaud.median).toFixed(0)}x trop tard. Il faut donc CHAUFFER`);
    L(`     les deux jetons des la decouverte du marche — un ordre signe et jete,`);
    L(`     qui ne part jamais.`);
  } else {
    L(`\n  🟢 Le cout a froid etait PAR PROCESSUS : meme un marche jamais vu signe`);
    L(`     en ${ms(neuf1)}. Rien a chauffer par marche.`);
  }
}

// ------------------------------------- 4. la latence du chemin d annulation

L(`\n== ANNULATION (la defense contre le risque de jambe) ==`);
if (ordresOuverts === null) {
  L('  non mesuree : impossible de verifier que le compte est vide.');
} else if (ordresOuverts > 0) {
  L(`  🔴 NON MESUREE : ${ordresOuverts} ordre(s) ouvert(s) sur le compte.`);
  L('     L appeler annulerait de VRAIS ordres. On ne mesure pas avec ca.');
} else {
  const annul = [];
  for (let i = 0; i < 5; i++) {
    const d = performance.now();
    try {
      const r = await client.cancelMarketOrders({ assetId: jeton });
      annul.push(performance.now() - d);
      if (i === 0) L(`  reponse : ${r.canceled.length} annule(s), ${Object.keys(r.notCanceled ?? {}).length} refuse(s) — le compte etait vide, donc 0 attendu`);
    } catch (e) {
      L(`  🔴 refusee : ${e?.message ?? e}`);
      break;
    }
  }
  if (annul.length) {
    dire('cancelMarketOrders', annul);
    L(`\n  C est le temps qu il faut pour retirer nos deux cotations d un marche.`);
    L(`  A comparer au mouvement du sous-jacent : 26,5 cents la minute mesure,`);
    L(`  soit ${((26.5 / 60) * (stats(annul).median / 1000)).toFixed(4)} cent pendant cette annulation.`);
  }
}

client.close?.();
L(`\n🟢 Termine. AUCUN ordre n a ete poste.`);
