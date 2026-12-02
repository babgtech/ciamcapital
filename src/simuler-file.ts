// SIMULATEUR DE FILE. Mesure la seule inconnue qui restait : si on poste les
// deux jambes en maker, a quelle frequence est-on servi DES DEUX COTES ?
//
//   node src/simuler-file.ts [minutes] [seuilCents] [parts] [decalageTicks]
//
// 🔴 AUCUN ORDRE N EST PASSE, aucune cle n est lue. On pose des paires
// HYPOTHETIQUES et on suit leur place dans la file reelle, trame par trame.
// Le README le disait : « rien n avance avant ce chiffre », et il se mesure en
// rejouant le marche, pas en engageant de l argent.
//
// Pourquoi c est fidele. La priorite est prix-puis-temps : toute la profondeur
// deja au niveau passe avant nous. Quand les echanges a notre prix depassent
// cette profondeur, le surplus nous aurait frappes — c est exactement ce que
// `PlaceEnFile` calcule. La seule chose que la simulation ne capture pas est
// l effet de NOTRE propre ordre sur le comportement des autres, negligeable
// aux tailles visees (5 a 100 parts contre une mediane de 72 paires au haut).
//
// Ce qu elle rend, et qui decide de tout :
//   - part des paires servies DES DEUX COTES (le cycle qui gagne)
//   - part des paires restees a UNE SEULE jambe (le risque de jambe, nu)
//   - part des paires jamais servies (sans effet : rien n a ete engage)
//   - pour les jambes seules : ce que la completion en taker aurait coute,
//     et si elle aurait ete gagnante — c est le reglage `margeCompletionCents`

import { marchesAVenir, heureDeLaPlace, WSS, type Marche } from './place.ts';
import { Carnets, PlaceEnFile, margeCents, enPrix, type CarnetJeton } from './carnet.ts';
import { gainNetCompletionTaker, perteSortieTaker } from './reglages.ts';

const MINUTES = Number(process.argv[2] ?? 10);
const SEUIL_CENTS = Number(process.argv[3] ?? 1);
const PARTS = Number(process.argv[4] ?? 5);
const DECALAGE = Number(process.argv[5] ?? 0);
/** On cesse d ouvrir une paire a moins de ce temps de la fin nominale. */
const ECHEANCE_S = Number(process.env.ECHEANCE_SORTIE_S ?? 45);
const MARCHES = Number(process.env.MARCHES_SIMULTANES ?? 4);

const L = (...a: unknown[]): void => console.log(...a);
const c2 = (x: number): string => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(2)}c`;

type Issue = 'DEUX' | 'UNE_SEULE' | 'AUCUNE';

type Paire = {
  slug: string;
  ouverteA: number;
  margeVisee: number;
  yes: PlaceEnFile;
  no: PlaceEnFile;
  prixYes: number;
  prixNo: number;
};

type Verdict = {
  slug: string;
  issue: Issue;
  margeVisee: number;
  /** Secondes entre la pose et le moment ou les deux jambes etaient servies. */
  delaiS: number | null;
  /** Pour une jambe seule : laquelle, et ce que la sortie aurait coute. */
  jambe: 'YES' | 'NO' | null;
  gainCompletion: number | null;
  perteCoupe: number | null;
  avancementYes: number | null;
  avancementNo: number | null;
};

const carnets = new Carnets();
const verdicts: Verdict[] = [];
const ouvertes = new Map<string, Paire>();
let marchesSuivis: Marche[] = [];
let ws: WebSocket | null = null;
let trames = 0;
let occasionsVues = 0;

// --------------------------------------------------------- ouverture d une paire

function tenterOuvrir(m: Marche, maintenantPlace: number): void {
  if (ouvertes.has(m.slug)) return;
  const yes = carnets.connu(m.jetons[0]);
  const no = carnets.connu(m.jetons[1]);
  if (!yes || !no) return;
  if (m.fin - maintenantPlace < ECHEANCE_S) return;

  // `margeCents` sert de PORTE DE FRAICHEUR autant que de mesure : il rend
  // `null` si l un des deux carnets n est pas ancre ou date de plus de 1,5 s.
  const marge = margeCents(yes, no);
  if (marge === null) return;
  occasionsVues += 1;
  // 🔴 Le seuil ne se teste PAS ici. Il porte sur la marge de NOS prix, qui
  // depend du decalage — `marge + 2 × DECALAGE`. L appliquer au haut de carnet
  // refusait des occasions valables des que le decalage etait positif.

  const aYes = yes.meilleurAchat();
  const aNo = no.meilleurAchat();
  if (aYes === null || aNo === null) return;

  // DECALAGE positif : on descend sous le meilleur achat — marge plus large,
  // servi plus rarement. DECALAGE NEGATIF : on AMELIORE le meilleur achat, ce
  // qui nous met en TETE DE FILE (plus personne devant, la priorite est
  // prix-puis-temps) mais coute `2 × |DECALAGE|` cents de marge, un cent par
  // jambe. A 1 cent de marge c est impossible ; a 3 cents, ameliorer d un tick
  // laisse 1 cent ET la premiere place. C est le vrai arbitrage de la
  // strategie, et c est pour le mesurer que le negatif est accepte ici.
  const cYes = aYes - DECALAGE;
  const cNo = aNo - DECALAGE;
  if (cYes < 1 || cNo < 1) return;

  // 🔴 En ameliorant, on peut CROISER le carnet : un achat au prix de la
  // meilleure vente nous rendrait TAKER, et la marge taker est negative. La
  // place le refuserait (`post_only_would_cross`), mais la simulation doit
  // refuser AUSSI, sinon elle compterait des remplissages impossibles.
  const vYes = yes.meilleureVente();
  const vNo = no.meilleureVente();
  if (vYes !== null && cYes >= vYes) return;
  if (vNo !== null && cNo >= vNo) return;

  // La marge REELLE a notre prix, pas celle du haut de carnet.
  if (100 - cYes - cNo < SEUIL_CENTS) return;

  ouvertes.set(m.slug, {
    slug: m.slug,
    ouverteA: Date.now(),
    margeVisee: 100 - cYes - cNo,
    yes: new PlaceEnFile(yes, true, cYes, PARTS),
    no: new PlaceEnFile(no, true, cNo, PARTS),
    prixYes: enPrix(cYes),
    prixNo: enPrix(cNo),
  });
}

/** Solde une paire et enregistre son issue. */
function clore(p: Paire, raison: string): void {
  const sYes = p.yes.servieReelle ?? p.yes.servieEstimee;
  const sNo = p.no.servieReelle ?? p.no.servieEstimee;
  const yesFait = sYes >= PARTS;
  const noFait = sNo >= PARTS;
  const issue: Issue = yesFait && noFait ? 'DEUX' : yesFait || noFait ? 'UNE_SEULE' : 'AUCUNE';

  let jambe: 'YES' | 'NO' | null = null;
  let gainCompletion: number | null = null;
  let perteCoupe: number | null = null;

  if (issue === 'UNE_SEULE') {
    jambe = yesFait ? 'YES' : 'NO';
    const detenue = yesFait ? p.yes : p.no;
    const manquante = yesFait ? p.no : p.yes;
    const prixPaye = enPrix(detenue.cents);
    const carnetManquant = carnets.connu(manquante.jeton);
    const carnetDetenu = carnets.connu(detenue.jeton);
    // 🔴 Le cout de completion ne depend PAS de la marge visee a l entree,
    // mais du prix auquel la jambe opposee se laisse PRENDRE maintenant.
    const ask = carnetManquant?.meilleureVente() ?? null;
    if (ask !== null) gainCompletion = gainNetCompletionTaker(prixPaye, enPrix(ask));
    const bid = carnetDetenu?.meilleurAchat() ?? null;
    if (bid !== null) perteCoupe = perteSortieTaker(prixPaye, enPrix(bid));
  }

  verdicts.push({
    slug: p.slug,
    issue,
    margeVisee: p.margeVisee,
    delaiS: issue === 'DEUX' ? (Date.now() - p.ouverteA) / 1000 : null,
    jambe,
    gainCompletion,
    perteCoupe,
    avancementYes: p.yes.vue()['avancementPct'] as number | null,
    avancementNo: p.no.vue()['avancementPct'] as number | null,
  });

  p.yes.fermer();
  p.no.fermer();
  ouvertes.delete(p.slug);
  void raison;
}

// --------------------------------------------------------------- le flux

function brancher(jetons: string[]): void {
  const s = new WebSocket(WSS);
  ws = s;
  s.addEventListener('open', () => {
    s.send(JSON.stringify({ assets_ids: jetons, type: 'market' }));
    L(`  WSS ouvert, ${jetons.length} jetons.`);
  });
  s.addEventListener('message', (ev: MessageEvent) => {
    trames += 1;
    carnets.avaler(typeof ev.data === 'string' ? ev.data : String(ev.data));
  });
  s.addEventListener('close', () => {
    if (ws !== s) return;
    L('  WSS ferme, rebranchement.');
    setTimeout(() => brancher(jetons), 2_000);
  });
  s.addEventListener('error', () => L('  WSS en erreur'));
}

async function rafraichirMarches(): Promise<void> {
  let m: Marche[];
  try {
    // Meme exigence que le moteur : un marche trop pres de sa fin ne peut
    // pas porter un cycle, et le compter faussait le denominateur.
    m = await marchesAVenir(MARCHES, ECHEANCE_S + 30);
  } catch (e) {
    L(`  decouverte en echec : ${e instanceof Error ? e.message : String(e)}`);
    return;
  }
  const neuf = m.map((x) => x.slug).sort().join(',');
  const vieux = marchesSuivis.map((x) => x.slug).sort().join(',');
  if (neuf === vieux) return;

  // Un marche qui disparait de la liste est fini : on solde ses paires.
  const vivants = new Set(m.map((x) => x.slug));
  for (const p of [...ouvertes.values()]) if (!vivants.has(p.slug)) clore(p, 'marche termine');

  marchesSuivis = m;
  L(`  marches : ${m.map((x) => x.slug.replace('btc-updown-5m-', '')).join(' ')}`);
  const ancien = ws;
  ws = null;
  try {
    ancien?.close();
  } catch {
    /* deja ferme */
  }
  brancher(m.flatMap((x) => [x.jetons[0], x.jetons[1]]));
}

// ------------------------------------------------------------------ principal

L(`== SIMULATEUR DE FILE ==`);
L(`  duree ${MINUTES} min | seuil ${SEUIL_CENTS}c | ${PARTS} parts/jambe | decalage ${DECALAGE} tick(s)`);
L(`  🔴 aucun ordre, aucune cle. On suit des paires hypothetiques.\n`);

await rafraichirMarches();

let decalagePlace = 0;
try {
  decalagePlace = (await heureDeLaPlace()) * 1000 - Date.now();
} catch {
  /* on garde l heure locale */
}
/** L heure de la PLACE : c est elle qui aligne les bornes de fin de marche. */
const maintenantPlace = (): number => Math.floor((Date.now() + decalagePlace) / 1000);

const minuteurs = [
  setInterval(() => void rafraichirMarches(), 20_000),
  setInterval(() => {
    if (ws?.readyState === WebSocket.OPEN) ws.send('PING');
  }, 10_000),
  // Toutes les 250 ms : on cherche une occasion, et on solde ce qui est echu.
  setInterval(() => {
    const t = maintenantPlace();
    for (const m of marchesSuivis) tenterOuvrir(m, t);
    for (const p of [...ouvertes.values()]) {
      const m = marchesSuivis.find((x) => x.slug === p.slug);
      const sYes = p.yes.servieReelle ?? p.yes.servieEstimee;
      const sNo = p.no.servieReelle ?? p.no.servieEstimee;
      if (sYes >= PARTS && sNo >= PARTS) clore(p, 'les deux jambes servies');
      else if (m && m.fin - t < ECHEANCE_S) clore(p, 'echeance');
    }
  }, 250),
  setInterval(() => {
    const d = verdicts.filter((v) => v.issue === 'DEUX').length;
    const u = verdicts.filter((v) => v.issue === 'UNE_SEULE').length;
    const a = verdicts.filter((v) => v.issue === 'AUCUNE').length;
    L(`  [${new Date().toISOString().slice(11, 19)}] ${trames} trames | ${ouvertes.size} paire(s) en vol | servies ${d} / une jambe ${u} / aucune ${a}`);
  }, 15_000),
];

await new Promise<void>((r) => setTimeout(r, MINUTES * 60_000));
for (const t of minuteurs) clearInterval(t);
for (const p of [...ouvertes.values()]) clore(p, 'fin de la simulation');
// `ws` n est affecte que dans des rappels : l analyse de flux ne les voit pas
// et le reduit a `null` ici, donc a `never` apres `?.`. Meme contournement que
// dans `src/etat.ts` — on passe par une vue, la valeur ne change pas.
const encours = ws as { close?: () => void } | null;
ws = null;
try {
  encours?.close?.();
} catch {
  /* deja ferme */
}

// ------------------------------------------------------------------ le rapport

const n = verdicts.length;
L(`\n== RESULTAT (${MINUTES} min, ${trames} trames) ==`);
L(`  occasions evaluees : ${occasionsVues}`);
L(`  paires posees      : ${n}`);
if (n === 0) {
  L(`\n  🔴 AUCUNE PAIRE POSEE. La marge n a jamais atteint ${SEUIL_CENTS}c, ou les`);
  L(`     carnets ne se sont jamais ancres. Ne rien conclure de ce tir.`);
  process.exit(2);
}

const pct = (k: number): string => `${((k / n) * 100).toFixed(1)} %`;
const deux = verdicts.filter((v) => v.issue === 'DEUX');
const une = verdicts.filter((v) => v.issue === 'UNE_SEULE');
const aucune = verdicts.filter((v) => v.issue === 'AUCUNE');

L(`\n  SERVIES DES DEUX COTES : ${deux.length} (${pct(deux.length)})   <- le cycle qui gagne`);
if (deux.length) {
  const delais = deux.map((v) => v.delaiS ?? 0).sort((a, b) => a - b);
  const marges = deux.map((v) => v.margeVisee);
  L(`      delai  : median ${delais[Math.floor(delais.length / 2)]?.toFixed(1)} s (min ${delais[0]?.toFixed(1)}, max ${delais.at(-1)?.toFixed(1)})`);
  L(`      marge  : ${(marges.reduce((a, b) => a + b, 0) / marges.length).toFixed(2)}c en moyenne`);
  L(`      gain   : ${(marges.reduce((a, b) => a + b, 0) / 100 * PARTS).toFixed(2)} USDC cumules sur ${PARTS} parts/jambe`);
}

L(`\n  UNE SEULE JAMBE : ${une.length} (${pct(une.length)})   <- LE RISQUE, nu`);
if (une.length) {
  const completables = une.filter((v) => v.gainCompletion !== null && v.gainCompletion > 0);
  const gains = une.map((v) => v.gainCompletion).filter((x): x is number => x !== null);
  const pertes = une.map((v) => v.perteCoupe).filter((x): x is number => x !== null);
  L(`      cote detenu : ${une.filter((v) => v.jambe === 'YES').length} YES / ${une.filter((v) => v.jambe === 'NO').length} NO`);
  if (gains.length) {
    L(`      completion en TAKER gagnante : ${completables.length}/${gains.length} (${((completables.length / gains.length) * 100).toFixed(0)} %)`);
    L(`         gain net median ${c2(gains.sort((a, b) => a - b)[Math.floor(gains.length / 2)] ?? 0)} la part (frais takers compris)`);
  }
  if (pertes.length) {
    L(`      couper la jambe couterait ${c2(pertes.sort((a, b) => a - b)[Math.floor(pertes.length / 2)] ?? 0)} la part (median)`);
  }
}

L(`\n  JAMAIS SERVIES : ${aucune.length} (${pct(aucune.length)})   <- sans effet, rien n a ete engage`);
if (aucune.length) {
  const av = aucune.flatMap((v) => [v.avancementYes, v.avancementNo]).filter((x): x is number => x !== null);
  if (av.length) L(`      file parcourue : ${(av.reduce((a, b) => a + b, 0) / av.length).toFixed(0)} % en moyenne avant l echeance`);
}

// 🔴 Le chiffre a retenir, et il doit etre dit en une ligne : combien de fois
// sur dix une paire posee laisse une jambe nue.
const risque = une.length / n;
L(`\n== LE CHIFFRE ==`);
L(`  une paire posee sur ${n > 0 ? (1 / Math.max(risque, 1 / n)).toFixed(1) : '?'} laisse une jambe seule (${pct(une.length)}).`);
if (deux.length === 0) {
  L(`  🔴 et AUCUNE n a ete servie des deux cotes : a ce seuil et cette taille,`);
  L(`     la strategie ne tourne pas. Changer le seuil ou le decalage avant d armer.`);
}
