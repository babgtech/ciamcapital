// Mesure la SEMANTIQUE du carnet dans le flux WSS. LECTURE SEULE, aucune cle.
//
//   node sondes/sonde-carnet.mjs [secondes]
//
// Ce qu elle resout. Pour afficher notre position dans la file d attente, il
// faut la taille DEVANT nous a notre prix — donc le carnet COMPLET, pas le
// haut de carnet. Le flux donne deux choses : des instantanes `book`, et des
// `price_change` par niveau. Reste la question qui decide de tout :
//
//   `size` d un `price_change`, c est la taille TOTALE du niveau, ou un DELTA ?
//
// On ne la devine pas. On reconstruit le carnet des DEUX facons depuis un
// instantane, puis on confronte chaque reconstruction a l instantane SUIVANT.
// Celle qui colle dit la verite ; l autre derive. C est la methode du depot :
// enregistrer puis decouvrir, au lieu d ecrire un parseur sur une doc supposee.
//
// 🔴 Et elle mesure un second fait, indispensable au simulateur de file : a
// quelle cadence le flux renvoie un instantane. C est la seule occasion de
// se RE-ANCRER quand on a rate une trame.

const GAMMA = 'https://gamma-api.polymarket.com';
const CLOB = 'https://clob.polymarket.com';
const WSS = 'wss://ws-subscriptions-clob.polymarket.com/ws/market';
const PAS = 300;

const DUREE_S = Number(process.argv[2] ?? 120);
const L = (...a) => console.log(...a);
const n2 = (x) => (x === null || x === undefined ? '—' : Number(x).toFixed(2));

async function jget(url) {
  const r = await fetch(url, { headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error(`${r.status} sur ${url}`);
  return r.json();
}

// ------------------------------------------------------- decouverte du marche
//
// Le slug est DETERMINISTE : btc-updown-5m-<fin unix>, bornes de 300 s. On vise
// le marche sans le chercher ; `public-search` rend des marches perimes.
async function marcheVivant() {
  const maintenant = Number(await jget(`${CLOB}/time`));
  if (!Number.isFinite(maintenant)) throw new Error('/time illisible');
  for (let i = 0; i <= 5; i++) {
    const fin = (Math.floor(maintenant / PAS) + i) * PAS;
    const slug = `btc-updown-5m-${fin}`;
    let ev;
    try {
      ev = (await jget(`${GAMMA}/events?slug=${slug}`))?.[0];
    } catch {
      continue;
    }
    const m = ev?.markets?.[0];
    if (!m?.clobTokenIds || m.acceptingOrders !== true) continue;
    let jetons;
    try {
      jetons = JSON.parse(m.clobTokenIds);
    } catch {
      continue;
    }
    if (!Array.isArray(jetons) || jetons.length !== 2) continue;
    return { slug, fin, conditionId: m.conditionId, jetons, resteS: fin - maintenant };
  }
  throw new Error('aucun marche 5 minutes ouvert aux ordres');
}

// ------------------------------------------------------------- le carnet
//
// Un cote = une table prix -> taille. On garde des CENTIMES ENTIERS en clef :
// le tick vaut 0,01 et comparer des flottants ferait divergier deux niveaux
// qui sont le meme (0.07 vs 0.07000000000000001).
const cents = (p) => Math.round(Number(p) * 100);

function poserAbsolu(table, prix, taille) {
  const c = cents(prix);
  if (!(taille > 0)) table.delete(c);
  else table.set(c, taille);
}
function poserDelta(table, prix, taille) {
  const c = cents(prix);
  const v = (table.get(c) ?? 0) + Number(taille);
  if (!(v > 0)) table.delete(c);
  else table.set(c, v);
}

/** Compare deux tables. Rend le nombre de niveaux qui ne concordent pas. */
function ecart(reconstruit, reference) {
  let faux = 0;
  let total = 0;
  let pire = 0;
  const clefs = new Set([...reconstruit.keys(), ...reference.keys()]);
  for (const c of clefs) {
    const a = reconstruit.get(c) ?? 0;
    const b = reference.get(c) ?? 0;
    total += 1;
    // Tolerance d un centieme de part : les tailles arrivent en decimal.
    const d = Math.abs(a - b);
    if (d > 0.01) {
      faux += 1;
      if (d > pire) pire = d;
    }
  }
  return { faux, total, pire };
}

/** Table d un cote d instantane. `bids` et `asks` du flux sont [{price,size}]. */
function tableDe(niveaux) {
  const t = new Map();
  for (const n of Array.isArray(niveaux) ? niveaux : []) poserAbsolu(t, n.price, Number(n.size));
  return t;
}

const meilleurAchat = (t) => (t.size ? Math.max(...t.keys()) : null);
const meilleureVente = (t) => (t.size ? Math.min(...t.keys()) : null);

// ------------------------------------------------------------------ la sonde

const marche = await marcheVivant();
L(`marche   : ${marche.slug} (fin dans ${marche.resteS} s)`);
L(`jetons   : ${marche.jetons.map((j) => j.slice(0, 10) + '…').join('  ')}`);
L(`duree    : ${DUREE_S} s\n`);

// 🔴 Un premier temoin, hors WSS : le carnet REST doit dire la meme chose que
// l instantane du flux. S ils divergent, c est le flux qu on croit, pas REST —
// mais il faut le SAVOIR, pas le supposer.
for (const j of marche.jetons) {
  try {
    const b = await jget(`${CLOB}/book?token_id=${j}`);
    const a = tableDe(b.bids);
    const v = tableDe(b.asks);
    // 🔴 L ordre des niveaux est PIEGEUX : le SDK documente les bids en ordre
    // CROISSANT et les asks en ordre DECROISSANT. Le meilleur niveau est donc
    // le DERNIER du tableau, pas le premier. On ne s y fie pas : on prend le
    // max et le min, qui sont vrais quel que soit l ordre.
    L(`REST ${j.slice(0, 8)}… : ${a.size} achats / ${v.size} ventes, meilleur achat ${n2((meilleurAchat(a) ?? 0) / 100)}, meilleure vente ${n2((meilleureVente(v) ?? 0) / 100)}`);
    L(`            premier bid du tableau = ${n2(b.bids?.[0]?.price)}, dernier = ${n2(b.bids?.at(-1)?.price)}  (le meilleur est le plus GRAND)`);
  } catch (e) {
    L(`REST ${j.slice(0, 8)}… : illisible (${e.message})`);
  }
}
L('');

/** Par jeton : l ancre, les deux reconstructions, et les comptes. */
const suivi = new Map();
for (const j of marche.jetons) {
  suivi.set(j, {
    ancre: null,
    abs: { achats: new Map(), ventes: new Map() },
    delta: { achats: new Map(), ventes: new Map() },
    changesDepuisAncre: 0,
    instantanes: 0,
    verdicts: [],
    profondeurMax: 0,
  });
}

let trames = 0;
let changements = 0;
let echanges = 0;
const t0 = Date.now();

const ws = new WebSocket(WSS);
ws.addEventListener('open', () => {
  ws.send(JSON.stringify({ assets_ids: marche.jetons, type: 'market' }));
  L('WSS ouvert. on ecoute…\n');
});

const battement = setInterval(() => {
  if (ws.readyState === WebSocket.OPEN) ws.send('PING');
}, 10_000);

ws.addEventListener('message', (ev) => {
  const brut = typeof ev.data === 'string' ? ev.data : String(ev.data);
  if (brut === 'PONG' || brut === 'pong') return;
  trames += 1;
  let corps;
  try {
    corps = JSON.parse(brut);
  } catch {
    return;
  }
  // Les trames arrivent SEULES ou en tableau : il faut gerer les deux.
  for (const item of Array.isArray(corps) ? corps : [corps]) {
    if (typeof item !== 'object' || item === null) continue;
    const genre = item.event_type ?? item.type ?? '';

    if (genre === 'book') {
      const s = suivi.get(String(item.asset_id ?? ''));
      if (!s) continue;
      const reference = { achats: tableDe(item.bids), ventes: tableDe(item.asks) };
      s.instantanes += 1;
      const prof = reference.achats.size + reference.ventes.size;
      if (prof > s.profondeurMax) s.profondeurMax = prof;

      // Premier instantane : on ancre, on ne juge rien.
      if (s.ancre !== null && s.changesDepuisAncre > 0) {
        s.verdicts.push({
          changes: s.changesDepuisAncre,
          niveaux: prof,
          abs: ecart(s.abs.achats, reference.achats),
          absV: ecart(s.abs.ventes, reference.ventes),
          delta: ecart(s.delta.achats, reference.achats),
          deltaV: ecart(s.delta.ventes, reference.ventes),
        });
      }
      s.ancre = Number(item.timestamp ?? Date.now());
      s.abs = { achats: new Map(reference.achats), ventes: new Map(reference.ventes) };
      s.delta = { achats: new Map(reference.achats), ventes: new Map(reference.ventes) };
      s.changesDepuisAncre = 0;
      continue;
    }

    if (genre === 'price_change' && Array.isArray(item.price_changes)) {
      for (const c of item.price_changes) {
        const s = suivi.get(String(c.asset_id ?? ''));
        if (!s || s.ancre === null) continue;
        changements += 1;
        s.changesDepuisAncre += 1;
        const achat = String(c.side ?? '') === 'BUY';
        poserAbsolu(achat ? s.abs.achats : s.abs.ventes, c.price, Number(c.size));
        poserDelta(achat ? s.delta.achats : s.delta.ventes, c.price, Number(c.size));
      }
      continue;
    }

    if (genre === 'last_trade_price') echanges += 1;
  }
});

ws.addEventListener('error', () => L('WSS en erreur'));

await new Promise((r) => setTimeout(r, DUREE_S * 1000));
clearInterval(battement);
try {
  ws.close();
} catch {
  /* deja ferme */
}

// ------------------------------------------------------------------ le verdict

const ecoule = (Date.now() - t0) / 1000;
L(`\n== RELEVE (${ecoule.toFixed(0)} s) ==`);
L(`  ${trames} trames, ${changements} changements de niveau, ${echanges} echanges`);

let totalAbs = 0;
let totalDelta = 0;
let totalChanges = 0;
let totalConfrontations = 0;

for (const [jeton, s] of suivi) {
  L(`\n-- ${jeton.slice(0, 12)}…`);
  L(`  instantanes recus : ${s.instantanes}  (1 toutes les ${s.instantanes > 1 ? (ecoule / (s.instantanes - 1)).toFixed(1) : '?'} s)`);
  L(`  profondeur max    : ${s.profondeurMax} niveaux sur les deux cotes`);
  if (s.verdicts.length === 0) {
    L('  🔴 aucune confrontation : pas deux instantanes avec des changements entre eux.');
    continue;
  }
  for (const v of s.verdicts) {
    const fauxAbs = v.abs.faux + v.absV.faux;
    const fauxDelta = v.delta.faux + v.deltaV.faux;
    totalAbs += fauxAbs;
    totalDelta += fauxDelta;
    totalChanges += v.changes;
    totalConfrontations += 1;
    L(
      `  apres ${String(v.changes).padStart(5)} changements sur ${String(v.niveaux).padStart(4)} niveaux : ` +
        `ABSOLU ${String(fauxAbs).padStart(4)} niveau(x) faux (pire ecart ${n2(Math.max(v.abs.pire, v.absV.pire))})  |  ` +
        `DELTA ${String(fauxDelta).padStart(4)} faux (pire ${n2(Math.max(v.delta.pire, v.deltaV.pire))})`,
    );
  }
}

L(`\n== VERDICT ==`);
if (totalConfrontations === 0) {
  L('  🔴 RIEN DE CONCLU : aucune confrontation. Relancer plus longtemps.');
  process.exit(2);
}
L(`  ${totalConfrontations} confrontations, ${totalChanges} changements appliques.`);
L(`  reconstruction ABSOLUE : ${totalAbs} niveaux faux au total`);
L(`  reconstruction DELTA   : ${totalDelta} niveaux faux au total`);
if (totalAbs < totalDelta) {
  L(`\n  🟢 \`size\` est la taille TOTALE du niveau. On remplace, on n additionne pas.`);
} else if (totalDelta < totalAbs) {
  L(`\n  🟢 \`size\` est un DELTA. On additionne.`);
} else {
  L(`\n  🔴 Les deux lectures se valent : la mesure ne tranche pas. Ne rien en conclure.`);
  process.exit(3);
}
// 🔴 Une porte toujours verte ne vaut rien : si la BONNE lecture laisse quand
// meme des niveaux faux, il reste quelque chose qu on n a pas compris, et le
// simulateur de file heriterait de ce trou en silence.
const meilleur = Math.min(totalAbs, totalDelta);
if (meilleur > 0) {
  L(`  ⚠️  mais la bonne lecture laisse ${meilleur} niveau(x) faux. Course entre`);
  L(`     l instantane et les changements, ou un genre de trame non traite.`);
}
