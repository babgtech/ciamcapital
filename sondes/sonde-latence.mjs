// Mesure la latence vers la place, depuis la machine qui execute ce script.
//
//   node sondes/sonde-latence.mjs [echantillons]
//
// A quoi ca sert : un bot maker se juge sur sa vitesse a SORTIR d une jambe
// seule. 100 ms de plus, c est 100 ms de plus a decouvert dans un marche qui
// bouge de 26 cents la minute. Il faut donc savoir ou le poser.
//
// Lecture seule, aucune cle.
const CLOB = 'https://clob.polymarket.com';
const WSS = 'wss://ws-subscriptions-clob.polymarket.com/ws/market';
const GAMMA = 'https://gamma-api.polymarket.com';

const n = Number(process.argv[2] ?? 20);
const L = (...a) => console.log(...a);

function stats(xs) {
  if (xs.length === 0) return null;
  const t = [...xs].sort((a, b) => a - b);
  const q = (p) => t[Math.min(t.length - 1, Math.floor((t.length - 1) * p))];
  return {
    n: t.length,
    min: t[0],
    med: q(0.5),
    p90: q(0.9),
    max: t[t.length - 1],
    moy: Math.round(t.reduce((a, b) => a + b, 0) / t.length),
  };
}
const ligne = (nom, s) =>
  s === null
    ? `  ${nom.padEnd(22)} aucune mesure`
    : `  ${nom.padEnd(22)} med ${String(s.med).padStart(4)} ms   min ${String(s.min).padStart(4)}   p90 ${String(s.p90).padStart(4)}   max ${String(s.max).padStart(4)}   (n=${s.n})`;

async function mesurer(url) {
  const ms = [];
  for (let i = 0; i < n; i++) {
    const t0 = performance.now();
    try {
      const r = await fetch(url, { headers: { accept: 'application/json' } });
      await r.arrayBuffer();
      ms.push(Math.round(performance.now() - t0));
    } catch {
      /* un echec ne compte pas comme une latence */
    }
  }
  return stats(ms);
}

L(`latence depuis cette machine (${n} echantillons par cible)\n`);
L('== REST ==');
L(ligne('clob /time', await mesurer(`${CLOB}/time`)));
L(ligne('clob /ok', await mesurer(`${CLOB}/ok`)));
L(ligne('gamma /events', await mesurer(`${GAMMA}/events?limit=1`)));

// Pour le WSS, ce qui compte est le temps d etablissement puis le delai
// jusqu a la PREMIERE trame : c est la chaine complete poignee de main +
// abonnement + premier evenement.
L('\n== WSS ==');
const ouvertures = [];
const premieres = [];
for (let i = 0; i < Math.min(n, 5); i++) {
  const t0 = performance.now();
  const resultat = await new Promise((resoudre) => {
    let fini = false;
    const ws = new WebSocket(WSS);
    const fermer = (o, p) => {
      if (fini) return;
      fini = true;
      try {
        ws.close();
      } catch {
        /* deja ferme */
      }
      resoudre({ ouverture: o, premiere: p });
    };
    const limite = setTimeout(() => fermer(null, null), 15_000);
    let ouverture = null;
    ws.addEventListener('open', () => {
      ouverture = Math.round(performance.now() - t0);
      // On s abonne a un marche vivant pour que des trames arrivent.
      fetch(`${GAMMA}/events?limit=1&closed=false`)
        .then((r) => r.json())
        .then((ev) => {
          const jetons = JSON.parse(ev?.[0]?.markets?.[0]?.clobTokenIds ?? '[]');
          ws.send(JSON.stringify({ assets_ids: jetons, type: 'market' }));
        })
        .catch(() => ws.send(JSON.stringify({ assets_ids: [], type: 'market' })));
    });
    ws.addEventListener('message', () => {
      clearTimeout(limite);
      fermer(ouverture, Math.round(performance.now() - t0));
    });
    ws.addEventListener('error', () => {
      clearTimeout(limite);
      fermer(ouverture, null);
    });
  });
  if (resultat.ouverture !== null) ouvertures.push(resultat.ouverture);
  if (resultat.premiere !== null) premieres.push(resultat.premiere);
}
L(ligne('ouverture', stats(ouvertures)));
L(ligne('premiere trame', stats(premieres)));
process.exit(0);
