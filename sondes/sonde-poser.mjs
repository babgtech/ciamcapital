// POSE UN VRAI ORDRE, LE PLUS PETIT POSSIBLE, ET L ANNULE. Puis DIT pourquoi
// ca a echoue si ca echoue.
//
//   node --env-file=.env sondes/sonde-poser.mjs
//
// 🔴 CETTE SONDE ENGAGE DE L ARGENT REEL. C est la seule de tout le depot.
//
// Pourquoi elle existe : le moteur publiait « REFUSEE : exception / exception »
// et la cause n etait nulle part. Les approbations sont en place, le solde
// suffit, l identite est bonne — et pourtant rien ne part. A ce stade, seul un
// VRAI envoi peut dire ce que la place repond.
//
// ═══ CE QUE CA RISQUE, CHIFFRE ═══
//
//   3 ordres au maximum, 5 parts chacun (le minimum de la place), a 0,01 $.
//   Soit 0,05 $ par ordre, 0,15 $ en tout — et seulement SI les trois etaient
//   servis, ce qui demanderait que le marche s effondre a 0,01 dans la seconde
//   ou l ordre vit.
//
// Les quatre garde-fous :
//   1. prix a 0,01 — a ~49 cents du marche, qui tourne autour de 0,50 ;
//   2. `postOnly: true` — la place REFUSE l ordre s il pouvait croiser, donc
//      il ne peut pas etre pris pour un taker ;
//   3. on choisit un marche a plus de 200 s de sa fin : loin de l effondrement
//      vers 0 ou 1 qui termine ces marches ;
//   4. annulation IMMEDIATE, puis verification qu il a bien disparu.
//
// ⚠️ Et elle ne boucle pas, ne reessaie pas, et s arrete au premier ennui.

import { createSecureClient, WalletType, OrderSide } from '@polymarket/client';
import { privateKey } from '@polymarket/client/viem';

const GAMMA = 'https://gamma-api.polymarket.com';
const CLOB = 'https://clob.polymarket.com';
const PAS = 300;
/** Prix de l ordre temoin, en dollars. Le plus bas que la grille autorise. */
const PRIX = 0.01;
/** Taille minimale de la place. */
const PARTS = 5;
/** On veut un marche qui ne va pas se resoudre pendant l essai. */
const RESTE_MINI_S = 200;

const L = (...a) => console.log(...a);

/** Decrit une erreur SANS en perdre la cause. Meme logique que src/ordres.ts. */
function decrire(e) {
  if (!(e instanceof Error)) return String(e);
  const bouts = [`${e.name}: ${e.message}`];
  for (const clef of ['code', 'status', 'statusCode', 'errorCode', 'detail', 'body', 'response', 'data']) {
    const v = e[clef];
    if (v === undefined || v === null) continue;
    const texte = typeof v === 'object' ? JSON.stringify(v) : String(v);
    if (texte && texte !== '{}' && texte !== '[object Object]') bouts.push(`${clef}=${texte.slice(0, 500)}`);
  }
  if (e.cause instanceof Error) bouts.push(`cause=${decrire(e.cause)}`);
  else if (e.cause !== undefined && e.cause !== null) bouts.push(`cause=${String(e.cause).slice(0, 500)}`);
  return bouts.join('\n     ');
}

async function jget(url) {
  const r = await fetch(url, { headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error(`${r.status} sur ${url}`);
  return r.json();
}

async function marcheVivant() {
  const maintenant = Number(await jget(`${CLOB}/time`));
  for (let i = 0; i <= 8; i++) {
    const fin = (Math.floor(maintenant / PAS) + i) * PAS;
    if (fin - maintenant < RESTE_MINI_S) continue;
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
    return { slug: `btc-updown-5m-${fin}`, jetons, resteS: fin - maintenant, tick: m.orderPriceMinTickSize, mini: m.orderMinSize, negRisk: m.negRisk };
  }
  throw new Error(`aucun marche 5 minutes a plus de ${RESTE_MINI_S} s de sa fin`);
}

// ─────────────────────────────────────────────────────────── le client
const cle = process.env.POLYMARKET_PRIVATE_KEY;
const portefeuille = process.env.POLYMARKET_WALLET;
if (!/^0x[0-9a-fA-F]{64}$/.test(cle ?? '')) {
  L('POLYMARKET_PRIVATE_KEY absente. Lancer avec --env-file=.env');
  process.exit(1);
}

const k = process.env.POLYMARKET_CLOB_API_KEY;
const s = process.env.POLYMARKET_CLOB_SECRET;
const p = process.env.POLYMARKET_CLOB_PASSPHRASE;
const client = await createSecureClient(
  k && s && p
    ? { signer: privateKey(cle), wallet: portefeuille, credentials: { key: k, secret: s, passphrase: p } }
    : { signer: privateKey(cle), wallet: portefeuille },
);

// 🔴 La meme porte que le passeur. Une mauvaise cle ne leve pas : elle signe
// FAUX, et on chercherait la cause du refus au mauvais endroit.
const a = client.account;
if (a.signerType !== 'OWNER' || a.walletType !== WalletType.POLY_PROXY) {
  L(`🔴 ARRET : ${a.signerType} sur type ${a.walletType} — attendu OWNER sur POLY_PROXY.`);
  process.exit(2);
}
L(`identite : OWNER sur POLY_PROXY`);

// ───────────────────────────────── l etat du compte AVANT de toucher a rien
try {
  const v = await client.fetchPortfolioValue();
  L(`portefeuille : ${JSON.stringify(v)}`);
} catch (e) {
  L(`portefeuille illisible : ${decrire(e)}`);
}
let ouvertsAvant = [];
try {
  ouvertsAvant = (await client.listOpenOrders().firstPage()).items;
  L(`ordres ouverts AVANT : ${ouvertsAvant.length}`);
  for (const o of ouvertsAvant.slice(0, 8)) {
    L(`   ${o.side} ${o.originalSize}@${o.price} servi ${o.sizeMatched} — ${o.status} (${o.id.slice(0, 10)}…)`);
  }
} catch (e) {
  L(`🔴 listOpenOrders a leve :\n     ${decrire(e)}`);
}

const marche = await marcheVivant();
L(`\nmarche : ${marche.slug}, fin dans ${marche.resteS} s`);
L(`         tick ${marche.tick}, taille mini ${marche.mini}, negRisk ${marche.negRisk}`);
L(`\n🔴 ON VA POSER DE VRAIS ORDRES : ${PARTS} parts a ${PRIX} $ = ${(PARTS * PRIX).toFixed(2)} $ l unite.`);

/** Annule tout sur un jeton et dit combien. */
async function nettoyer(jeton, quoi) {
  try {
    const r = await client.cancelMarketOrders({ assetId: jeton });
    L(`   nettoyage ${quoi} : ${r.canceled.length} annule(s), ${Object.keys(r.notCanceled ?? {}).length} refuse(s)`);
    return r.canceled.length;
  } catch (e) {
    L(`   🔴 nettoyage ${quoi} A LEVE :\n     ${decrire(e)}`);
    return -1;
  }
}

function lire(r) {
  if (r?.ok === true) return `🟢 ACCEPTE — statut ${r.status}, id ${String(r.orderId).slice(0, 12)}…, making ${r.makingAmount}, taking ${r.takingAmount}`;
  return `🔴 REFUSE — code ${r?.code ?? '?'} : ${r?.message ?? '(sans message)'}`;
}

// ═══════════════════════════ ESSAI 1 : UN SEUL ordre, via placeLimitOrder
L(`\n== ESSAI 1 : UN ordre, placeLimitOrder, postOnly ==`);
let ok1 = false;
try {
  const t = performance.now();
  const r = await client.placeLimitOrder({
    assetId: marche.jetons[0],
    price: PRIX,
    size: PARTS,
    side: OrderSide.BUY,
    postOnly: true,
  });
  L(`   ${lire(r)}  (${(performance.now() - t).toFixed(0)} ms)`);
  ok1 = r?.ok === true;
} catch (e) {
  L(`   🔴 A LEVE :\n     ${decrire(e)}`);
}
await nettoyer(marche.jetons[0], 'essai 1');

// ═══════════════════════ ESSAI 2 : signer puis poster separement (postOrder)
L(`\n== ESSAI 2 : createLimitOrder puis postOrder (le chemin du moteur) ==`);
try {
  const signe = await client.createLimitOrder({
    assetId: marche.jetons[0],
    price: PRIX,
    size: PARTS,
    side: OrderSide.BUY,
    postOnly: true,
  });
  L(`   signe : ${signe.makerAmount} / ${signe.takerAmount}, type ${signe.orderType}, sigType ${signe.signatureType}, postOnly ${signe.postOnly}`);
  const t = performance.now();
  const r = await client.postOrder(signe);
  L(`   ${lire(r)}  (${(performance.now() - t).toFixed(0)} ms)`);
} catch (e) {
  L(`   🔴 A LEVE :\n     ${decrire(e)}`);
}
await nettoyer(marche.jetons[0], 'essai 2');

// ═════════════════ ESSAI 3 : LE LOT DE DEUX, c est ce que poserPaire utilise
L(`\n== ESSAI 3 : postOrders([yes, no]) — le chemin du mode ensembles ==`);
try {
  const [sy, sn] = await Promise.all([
    client.createLimitOrder({ assetId: marche.jetons[0], price: PRIX, size: PARTS, side: OrderSide.BUY, postOnly: true }),
    client.createLimitOrder({ assetId: marche.jetons[1], price: PRIX, size: PARTS, side: OrderSide.BUY, postOnly: true }),
  ]);
  const t = performance.now();
  const rs = await client.postOrders([sy, sn]);
  L(`   lot de ${rs.length} reponse(s) en ${(performance.now() - t).toFixed(0)} ms :`);
  for (const [i, r] of rs.entries()) L(`     jambe ${i === 0 ? 'YES' : 'NO'} : ${lire(r)}`);
} catch (e) {
  L(`   🔴 LE LOT A LEVE :\n     ${decrire(e)}`);
  L(`   -> c est CE chemin que poserPaire utilise. Si l essai 1 ou 2 a marche`);
  L(`      et pas celui-ci, le defaut est dans le LOT, pas dans l ordre.`);
}
await nettoyer(marche.jetons[0], 'essai 3 YES');
await nettoyer(marche.jetons[1], 'essai 3 NO');

// ═══════════════════════════════════════ LA VERIFICATION QUI COMPTE VRAIMENT
L(`\n== APRES : reste-t-il quelque chose de nous au carnet ? ==`);
try {
  const apres = (await client.listOpenOrders().firstPage()).items;
  L(`   ordres ouverts APRES : ${apres.length} (avant : ${ouvertsAvant.length})`);
  const avant = new Set(ouvertsAvant.map((o) => o.id));
  const neufs = apres.filter((o) => !avant.has(o.id));
  if (neufs.length === 0) {
    L(`   🟢 aucun ordre de cette sonde n est reste. Rien n est engage.`);
  } else {
    // 🔴 C est le seul resultat inacceptable : on a laisse quelque chose.
    L(`   🔴🔴 ${neufs.length} ordre(s) de la sonde SONT RESTES — a annuler :`);
    for (const o of neufs) L(`      ${o.side} ${o.originalSize}@${o.price} servi ${o.sizeMatched} (${o.id})`);
    L(`   Commande : node -e "…cancelAll()" ou depuis l interface Polymarket.`);
  }
} catch (e) {
  L(`   🔴 verification impossible :\n     ${decrire(e)}`);
}

void ok1;
client.close?.();
L(`\nTermine.`);
