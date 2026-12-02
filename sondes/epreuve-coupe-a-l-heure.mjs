// LA COUPE DURE PART-ELLE A L HEURE ? Mesure des DEUX conceptions, cote a cote.
//
//   node sondes/epreuve-coupe-a-l-heure.mjs
//
// 🔴 CE QU ON MESURE ET CE QU ON NE MESURE PAS. Ce banc ne touche pas
// `moteur.ts` : il execute les deux PATRONS — l ancien et le neuf — sur un
// faux travail, et chiffre leur retard. Ce n est donc pas une porte de non-
// regression sur le moteur, c est la MESURE qui dit pourquoi le patron a
// change. Le vrai chiffre du moteur est le `retardMs` que `couper()` publie a
// chaque coupe : lui vient de la place et des horloges reelles.
//
// ⚠️ ET C EST POURQUOI ON NE POUVAIT PAS LE MESURER A BLANC. Pour voir une
// coupe il faut un remplissage ; a blanc le remplissage est estime par la file,
// et sur BTC up/down 5 min il y a 1 700 a 1 900 parts devant nous au meilleur
// achat (mesure du 02/12/2026). Ameliorer d un tick pour passer premier est
// refuse : sur un carnet a 1 cent d ecart, `bid + 1` croise l ask. Aucun
// remplissage simule n est donc possible sur ce carnet.
//
// LE CONSTAT A L ORIGINE : coupe reglee a 8 000 ms au panel, position gardee
// ouverte bien au-dela, signale par Raoul le 02/12/2026.

const COUPE_MS = 8_000;
/** Ce que fait VRAIMENT la boucle du moteur avant d arriver a la coupe. */
const TRAVAIL_MS = 400; // un aller-retour vers la place, large mais plausible
const TRAVAUX = 3; // reconciliation signee + annulation + pose
/** On ne va pas attendre 8 s par scenario : tout est a l echelle. */
const ECHELLE = 20;

const dormir = (ms) => new Promise((r) => setTimeout(r, ms));
const coupeMs = COUPE_MS / ECHELLE;
const travailMs = TRAVAIL_MS / ECHELLE;

/**
 * L ANCIEN PATRON. La coupe est une condition DANS la boucle de decision, et la
 * boucle `await` plusieurs allers-retours vers la place avant d y arriver.
 * `setInterval` relance sans attendre, donc les passes se chevauchent et le
 * travail s empile.
 */
async function ancien() {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const echeance = t0 + coupeMs;
    let coupeA = null;
    const minuteur = setInterval(async () => {
      // Le travail qui passe AVANT la verification de l heure : c est tout le
      // defaut, et il est litteral — `avancerTours()` faisait
      // `await reconcilier()` puis `await recoterSiBesoin(x)` par cycle.
      for (let i = 0; i < TRAVAUX; i += 1) await dormir(travailMs);
      if (coupeA === null && Date.now() >= echeance) {
        coupeA = Date.now();
        clearInterval(minuteur);
        resolve(coupeA - echeance);
      }
    }, 250 / ECHELLE);
  });
}

/**
 * LE PATRON NEUF. Un `setTimeout` pose a l instant du remplissage. La boucle
 * continue de tourner et de s empiler — elle n a plus rien a voir avec l heure
 * de la coupe.
 */
async function neuf() {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const echeance = t0 + coupeMs;
    // La meme boucle occupee tourne en parallele : on ne triche pas en la
    // retirant, c est exactement la situation du moteur.
    const boucle = setInterval(async () => {
      for (let i = 0; i < TRAVAUX; i += 1) await dormir(travailMs);
    }, 250 / ECHELLE);
    setTimeout(() => {
      clearInterval(boucle);
      resolve(Date.now() - echeance);
    }, coupeMs);
  });
}

console.log(`Coupe a ${COUPE_MS} ms, boucle chargee de ${TRAVAUX} × ${TRAVAIL_MS} ms d allers-retours.`);
console.log(`(tout est a l echelle 1/${ECHELLE} pour que le banc dure quelques secondes)`);
console.log('');

const retards = { ancien: [], neuf: [] };
for (let essai = 0; essai < 5; essai += 1) {
  retards.ancien.push(await ancien());
  retards.neuf.push(await neuf());
}

const pire = (a) => Math.max(...a);
const moy = (a) => a.reduce((s, n) => s + n, 0) / a.length;
// Les retards sont mesures a l echelle : on les ramene au temps reel.
const reel = (ms) => Math.round(ms * ECHELLE);

console.log(`ANCIEN PATRON (la coupe est une condition dans la boucle chargee)`);
console.log(`  retard moyen ${reel(moy(retards.ancien))} ms, pire cas ${reel(pire(retards.ancien))} ms`);
console.log(`PATRON NEUF (minuteur dedie, meme boucle chargee a cote)`);
console.log(`  retard moyen ${reel(moy(retards.neuf))} ms, pire cas ${reel(pire(retards.neuf))} ms`);
console.log('');

let echecs = 0;
const dit = (ok, quoi, detail) => {
  if (!ok) echecs += 1;
  console.log(`${ok ? 'OK   ' : 'ECHEC'} ${quoi}${detail ? ` — ${detail}` : ''}`);
};

// L alerte du moteur est a 300 ms ; le critere d acceptation du cahier des
// charges dit « 100 % des coupes dures executees a l heure ».
dit(
  reel(pire(retards.neuf)) < 300,
  'le minuteur dedie tient sous les 300 ms d alerte',
  `pire cas ${reel(pire(retards.neuf))} ms`,
);
dit(
  reel(pire(retards.ancien)) > reel(pire(retards.neuf)),
  'et l ancien patron est MESURABLEMENT en retard sur lui',
  `${reel(pire(retards.ancien))} ms contre ${reel(pire(retards.neuf))} ms`,
);

console.log('');
console.log(`${echecs === 0 ? '🟢' : '🔴'} ${echecs} echec(s).`);
process.exit(echecs === 0 ? 0 : 1);
