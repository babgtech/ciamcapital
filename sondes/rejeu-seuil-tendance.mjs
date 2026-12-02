// REJEU DU DECLENCHEUR `SEUIL_TENDANCE` SUR DES TRAMES ENREGISTREES.
// Cahier des charges §8.3 : « rejeu sur des donnees de marche enregistrees ».
//
//   node sondes/rejeu-seuil-tendance.mjs
//   SEUIL=55 FENETRE=20 MINI=85 node sondes/rejeu-seuil-tendance.mjs
//
// 🔴 A QUELLE QUESTION CA REPOND. Le moteur en mode `SEUIL_TENDANCE` peut
// tourner une heure sans rien faire, et on ne saura pas si c est parce que le
// declencheur est trop exigeant ou parce qu il est CASSE. Les deux se
// ressemblent exactement : un journal vide. Mesure du 02/12/2026, 4 marches
// suivis pendant 4 minutes : fenetre remplie a 5/5, et zero entree — parce que
// le meilleur ask restait scotche a 0,50/0,51, donc aucune derive, donc NEUTRE.
// C est le comportement voulu, mais ca ne prouve rien.
//
// Ce rejeu rejoue de vraies trames et compte les declenchements. S il en trouve
// zero a tout reglage, le declencheur ne mord jamais et le mode est decoratif.
//
// ⚠️ CE QU IL NE DIT PAS : si un cycle declenche aurait ETE SERVI, ni s il
// aurait ete rentable. Il ne mesure que le DECLENCHEUR. La file d attente, elle,
// a son propre simulateur (`src/simuler-file.ts`), et son verdict est deja
// connu et negatif au meilleur achat.

import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { Tendance } from '../src/tendance.ts';

const SEUIL = Number(process.env.SEUIL ?? 55);
const FENETRE = Number(process.env.FENETRE ?? 20);
const MINI = Number(process.env.MINI ?? 85);
const PLAFOND = Number(process.env.PLAFOND ?? 95);

const chemin =
  process.env.TRAMES ??
  (existsSync('donnees')
    ? readdirSync('donnees')
        .filter((f) => f.startsWith('brut-') && f.endsWith('.jsonl'))
        .map((f) => `donnees/${f}`)[0]
    : undefined);

if (chemin === undefined || !existsSync(chemin)) {
  console.log('Aucune trame enregistree. TRAMES=<fichier.jsonl>, ou npm run enregistrer.');
  process.exit(2);
}

console.log(`Rejeu de ${chemin}`);
console.log(`Reglages : seuil taker ${SEUIL}c, fenetre ${FENETRE}, pression mini ${MINI} %, plafond poursuite ${PLAFOND}c`);
console.log('');

const ask = new Map(); // asset -> meilleur ask en cents
const tend = new Map(); // asset -> Tendance
/** Etat par jeton : on ne recompte pas un declenchement deja en cours. */
const enCours = new Map();

const stats = {
  echanges: 0,
  fenetresPleines: 0,
  haussieres: 0,
  declenchements: 0,
  /** Declenchements refuses par le plafond de poursuite. */
  horsPlafond: 0,
  /** Declenchements refuses parce que l ask n a pas atteint le seuil. */
  sousSeuil: 0,
  /**
   * 🔴 LES DEUX COTES D UN MEME MARCHE HAUSSIERS EN MEME TEMPS. Impossible sur
   * un marche binaire (`p_up + p_down ≈ 1`) : quand ca arrive, la fenetre ne
   * discrimine pas et le choix du cote se fait sur du bruit. C est le chiffre
   * qui dit si `tendanceMiniPct` et `fenetreTendance` sont bien regles.
   */
  deuxCotesHaussiers: 0,
};
/** marche -> jeton -> direction, pour reperer l ambiguite ci-dessus. */
const directionParMarche = new Map();
const exemples = [];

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
    if (ev.event_type === 'book' && Array.isArray(ev.asks)) {
      const asks = ev.asks.map((x) => Math.round(Number(x.price) * 100)).filter(Number.isFinite);
      if (asks.length) ask.set(ev.asset_id, Math.min(...asks));
    } else if (ev.event_type === 'price_change' && Array.isArray(ev.price_changes)) {
      for (const c of ev.price_changes) {
        const a = Math.round(Number(c.best_ask) * 100);
        if (Number.isFinite(a)) ask.set(c.asset_id, a);
      }
    } else if (ev.event_type === 'last_trade_price') {
      const jeton = ev.asset_id;
      const a = ask.get(jeton) ?? null;
      let t = tend.get(jeton);
      if (t === undefined) {
        t = new Tendance(FENETRE);
        tend.set(jeton, t);
      }
      if (!t.echange(String(ev.side), a)) continue;
      stats.echanges += 1;
      const l = t.lire(FENETRE, MINI, a);
      if (l.echanges >= FENETRE) stats.fenetresPleines += 1;

      // L ambiguite se mesure au niveau du MARCHE, pas du jeton : il faut les
      // deux cotes pour la voir.
      let parJeton = directionParMarche.get(ev.market);
      if (parJeton === undefined) {
        parJeton = new Map();
        directionParMarche.set(ev.market, parJeton);
      }
      parJeton.set(jeton, l.direction);
      const hausses = [...parJeton.values()].filter((d) => d === 'HAUSSIERE').length;
      if (hausses >= 2) stats.deuxCotesHaussiers += 1;

      if (l.direction !== 'HAUSSIERE') {
        enCours.set(jeton, false);
        continue;
      }
      stats.haussieres += 1;
      if (a === null) continue;
      if (a < SEUIL) {
        stats.sousSeuil += 1;
        continue;
      }
      if (a > PLAFOND) {
        stats.horsPlafond += 1;
        continue;
      }
      // Un seul declenchement par episode haussier : le moteur n ouvrirait
      // qu un cycle, et ne reouvrirait qu apres l avoir clos.
      if (enCours.get(jeton) === true) continue;
      enCours.set(jeton, true);
      stats.declenchements += 1;
      if (exemples.length < 8) {
        exemples.push(
          `${new Date(Number(ev.timestamp)).toISOString().slice(11, 19)} ${jeton.slice(0, 8)}… ` +
            `taker ${(a / 100).toFixed(2)} => achat ${((a - 1) / 100).toFixed(2)} — ${l.pourquoi}`,
        );
      }
    }
  }
}

console.log(`echanges lus              ${stats.echanges}`);
console.log(`fenetres pleines          ${stats.fenetresPleines}`);
console.log(`instants HAUSSIERS        ${stats.haussieres}`);
console.log(`  dont sous le seuil      ${stats.sousSeuil}`);
console.log(`  dont au-dela du plafond ${stats.horsPlafond}`);
console.log(`DECLENCHEMENTS            ${stats.declenchements}`);
console.log(`les DEUX cotes haussiers  ${stats.deuxCotesHaussiers}  (impossible sur un marche binaire : si ce n est pas ~0, la fenetre ne discrimine pas)`);
console.log('');
if (exemples.length) {
  console.log('Les premiers declenchements :');
  for (const e of exemples) console.log(`  ${e}`);
  console.log('');
}

let echecs = 0;
const dit = (ok, quoi, detail = '') => {
  if (!ok) echecs += 1;
  console.log(`${ok ? 'OK   ' : 'ECHEC'} ${quoi}${detail ? ` — ${detail}` : ''}`);
};

dit(stats.echanges > 50, 'assez d echanges rejoues pour conclure', `${stats.echanges}`);
// 🔴 LA PORTE : le declencheur doit mordre au moins une fois sur des trames
// reelles. Zero partout voudrait dire qu il ne peut PAS declencher — un mode
// qui ne fera jamais rien, et dont le journal vide ressemblerait a une panne.
dit(
  stats.haussieres > 0,
  'la detection trouve des instants HAUSSIERS sur des trames reelles',
  `${stats.haussieres} instant(s)`,
);
// 🔴 ET ELLE DOIT CHOISIR UN COTE. Si les deux cotes d un marche binaire se
// disent haussiers souvent, « suivre la tendance » ne designe plus de
// direction : le bot tire au sort. On tolere quelques instants — le temps
// qu une fenetre se vide apres un retournement — pas une proportion.
const partAmbigue = stats.haussieres > 0 ? stats.deuxCotesHaussiers / stats.haussieres : 0;
dit(
  partAmbigue < 0.25,
  'et elle CHOISIT un cote : l ambiguite reste marginale',
  `${(partAmbigue * 100).toFixed(1)} % des instants haussiers (${stats.deuxCotesHaussiers})`,
);

console.log('');
console.log(`${echecs === 0 ? '🟢' : '🔴'} ${echecs} echec(s).`);
process.exit(echecs === 0 ? 0 : 1);
