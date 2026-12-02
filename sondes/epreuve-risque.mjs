// L EPREUVE DE LA PORTE DE RISQUE. Elle rejoue les trois bugs du 02/12/2026 et
// doit ETRE ROUGE si on les rejoue dans le code.
//
//   node sondes/epreuve-risque.mjs
//
// 🔴 POURQUOI UN BANC SUR UNE FONCTION PURE, ET PAS SUR LE MOTEUR. La decision
// d engager de l argent vivait DANS la boucle du moteur, melee au reseau, a
// l horloge et au carnet : elle n etait donc eprouvable qu avec un compte, de
// l argent et de la patience. Elle vit maintenant dans `src/risque.ts`, qui ne
// connait ni reseau ni horloge. Ce banc tourne en 30 ms, sans cle, et le cas
// « 5 $ demandes, 20 $ engages » y est une ligne.
//
// ⚠️ CE QU IL NE COUVRE PAS, ET IL FAUT LE SAVOIR. La porte dit non ; elle ne
// POSE pas les ordres. Deux proprietes du moteur restent hors de sa portee :
//   - le verrou `ouvertures` (deux passes concurrentes de la boucle) ;
//   - la coupe dure tiree a l heure par son minuteur.
// Celles-la se mesurent en faisant tourner le moteur a blanc et en lisant
// `risque.ouverturesEnVol` et le `retardMs` des coupes dans le journal.

import { porteRisque, coutUsdc } from '../src/risque.ts';

let echecs = 0;
let passes = 0;

const dit = (ok, quoi, detail = '') => {
  if (ok) passes += 1;
  else echecs += 1;
  console.log(`${ok ? 'OK   ' : 'ECHEC'} ${quoi}${detail ? ` — ${detail}` : ''}`);
};

/** Un marche vierge : rien ouvert, rien perdu, rien verrouille. */
const marcheVierge = () => ({
  cycleOuvert: false,
  verrouille: false,
  enPauseJusqua: null,
  perteUsdc: 0,
  cyclesPerdants: 0,
});

/** Un etat global vierge : rien engage, rien perdu. */
const globalVierge = () => ({
  cyclesOuverts: 0,
  expositionUsdc: 0,
  perteJourUsdc: 0,
  maintenant: 1_000_000,
});

/** Les reglages du tir du 02/12/2026, tels qu ils etaient au panel. */
const LIMITES = {
  montantUsdc: 5,
  expositionMaxUsdc: 5,
  cyclesMax: 1,
  echeanceSortieS: 45,
  plafondPerteJourUsdc: 20,
  plafondPerteMarcheUsdc: 2,
  cyclesPerdantsMaxMarche: 2,
};

const demande = (montantUsdc = 5, resteS = 200, slug = 'btc-updown-5m-A') => ({ slug, montantUsdc, resteS });

/** Attend un OUI. */
function attendreOui(quoi, d, m = marcheVierge(), g = globalVierge(), r = LIMITES) {
  const v = porteRisque(d, m, g, r);
  dit(v.ok === true, quoi, v.ok ? '' : `refuse [${v.code}] ${v.pourquoi}`);
}

/** Attend un NON, ET LE BON CODE. Un refus pour une autre raison ne prouve rien. */
function attendreNon(quoi, code, d, m = marcheVierge(), g = globalVierge(), r = LIMITES) {
  const v = porteRisque(d, m, g, r);
  if (v.ok) {
    dit(false, quoi, 'AUTORISE alors qu il fallait refuser');
    return;
  }
  dit(v.code === code, quoi, v.code === code ? v.pourquoi : `refuse pour « ${v.code} » au lieu de « ${code} » : ${v.pourquoi}`);
}

console.log('═══ 1. LE CHEMIN NORMAL. Une porte qui refuse tout serait verte sur tous');
console.log('       les autres cas : il faut d abord prouver qu elle laisse passer.');
attendreOui('un premier cycle de 5 $ sur un marche vierge est AUTORISE', demande(5, 200));

console.log('');
console.log('═══ 2. « 5 $ AU PANEL, 20 $ ENGAGES ». Le bug tel qu il s est produit.');
// 4 cycles de 5 $ sont partis. Chacun etait conforme A LUI SEUL — c est ce qui
// rendait le defaut invisible. Il faut que le SECOND soit deja refuse.
attendreNon(
  'un 2e cycle de 5 $ alors que 5 $ sont deja engages est REFUSE',
  'exposition_max',
  demande(5, 200, 'btc-updown-5m-B'),
  marcheVierge(),
  { ...globalVierge(), cyclesOuverts: 1, expositionUsdc: 5 },
);
attendreNon(
  'les 20 $ du tir reel (4 × 5 $) sont REFUSES',
  'exposition_max',
  demande(5, 200, 'btc-updown-5m-D'),
  marcheVierge(),
  { ...globalVierge(), cyclesOuverts: 3, expositionUsdc: 15 },
);
// 🔴 Et le plafond ne doit pas etre contournable par un seul gros ordre.
attendreNon(
  'un seul ordre de 20 $ pour un montant par cycle de 5 $ est REFUSE',
  'montant_par_cycle',
  demande(20, 200),
);

console.log('');
console.log('═══ 3. LE RE-COTAGE QUI GROSSIT. 10 parts decidees a 0,50 valent 5,00 $ ;');
console.log('       reposees a 0,60 elles en valent 6,00. La taille en parts n avait');
console.log('       pas change, le montant si — et aucune porte ne le voyait.');
dit(coutUsdc(10, 0.5) === 5, 'coutUsdc(10 parts, 0,50) vaut bien 5,00 $', `${coutUsdc(10, 0.5)} $`);
dit(coutUsdc(10, 0.6) === 6, 'coutUsdc(10 parts, 0,60) vaut bien 6,00 $', `${coutUsdc(10, 0.6)} $`);
attendreNon(
  're-coter 10 parts a 0,60 (6,00 $) sous un montant par cycle de 5 $ est REFUSE',
  'montant_par_cycle',
  demande(coutUsdc(10, 0.6), 200),
);
attendreOui(
  'mais 8 parts a 0,60 (4,80 $) tiennent et sont AUTORISEES',
  demande(coutUsdc(8, 0.6), 200),
);

console.log('');
console.log('═══ 4. LES 4 POSITIONS. Deux portes, pas une.');
attendreNon(
  'un 2e cycle sur le MEME marche est REFUSE',
  'cycle_deja_ouvert',
  demande(5, 200),
  { ...marcheVierge(), cycleOuvert: true },
  { ...globalVierge(), cyclesOuverts: 1, expositionUsdc: 5 },
);
// Avec un plafond d exposition large, c est `cyclesMax` qui doit tenir seul :
// sinon « se concentrer sur un marche » ne serait vrai qu a petit montant.
attendreNon(
  'un 2e cycle ailleurs est REFUSE par cyclesMax meme si l argent le permet',
  'cycles_max',
  demande(5, 200, 'btc-updown-5m-B'),
  marcheVierge(),
  { ...globalVierge(), cyclesOuverts: 1, expositionUsdc: 5 },
  { ...LIMITES, expositionMaxUsdc: 100 },
);
attendreOui(
  'et a cyclesMax 2, le 2e cycle passe — le reglage est respecte dans les deux sens',
  demande(5, 200, 'btc-updown-5m-B'),
  marcheVierge(),
  { ...globalVierge(), cyclesOuverts: 1, expositionUsdc: 5 },
  { ...LIMITES, cyclesMax: 2, expositionMaxUsdc: 100 },
);

console.log('');
console.log('═══ 5. CE QU UN CYCLE LAISSE DERRIERE LUI.');
attendreNon(
  'un marche ou l on a gagne est VERROUILLE',
  'marche_verrouille',
  demande(5, 200),
  { ...marcheVierge(), verrouille: true },
);
attendreNon(
  'un marche en pause apres un cycle perdant est REFUSE',
  'marche_en_pause',
  demande(5, 200),
  { ...marcheVierge(), enPauseJusqua: 1_010_000 },
);
attendreOui(
  'et la pause EXPIRE : passe l instant, le marche est de nouveau ouvert',
  demande(5, 200),
  { ...marcheVierge(), enPauseJusqua: 999_999 },
);
attendreNon(
  'deux cycles perdants sur un marche et on l abandonne',
  'cycles_perdants',
  demande(5, 200),
  { ...marcheVierge(), cyclesPerdants: 2 },
);
attendreNon(
  '2 $ perdus sur un marche et on l abandonne',
  'perte_marche',
  demande(5, 200),
  { ...marcheVierge(), perteUsdc: 2 },
);
attendreNon(
  'la perte du jour au plafond ferme TOUT, meme un marche vierge',
  'perte_jour',
  demande(5, 200),
  marcheVierge(),
  { ...globalVierge(), perteJourUsdc: 20 },
);

console.log('');
console.log('═══ 6. L ECHEANCE. Pas d entree a moins de `echeanceSortieS` de la fin :');
console.log('       une position ouverte la ne pourrait plus etre soldee en maker.');
attendreNon('45 s avant la fin, aucune entree', 'echeance', demande(5, 45));
attendreNon('30 s avant la fin, aucune entree', 'echeance', demande(5, 30));
attendreOui('46 s avant la fin, c est encore permis', demande(5, 46));

console.log('');
console.log('═══ 7. LES CAS LIMITES DU FLOTTANT. 3 parts a 1/3 ne font pas pile 1,00 $,');
console.log('       et un plafond pose a la main ne doit pas se faire refuser pour ca.');
attendreOui(
  'un montant egal au plafond au centime pres passe',
  demande(5.004, 200),
);
attendreNon(
  'mais deux centimes au-dessus du plafond, non',
  'montant_par_cycle',
  demande(5.02, 200),
);
attendreNon('un montant nul est refuse', 'montant_nul', demande(0, 200));
attendreNon('un montant negatif est refuse', 'montant_nul', demande(-5, 200));

console.log('');
console.log(`${echecs === 0 ? '🟢' : '🔴'} ${passes} assertion(s) vraie(s), ${echecs} echec(s).`);
if (echecs > 0) {
  console.log('');
  console.log('🔴 UN ECHEC ICI VEUT DIRE QUE LE BOT PEUT ENGAGER PLUS QUE CE QUI EST');
  console.log('   CONFIGURE. Ne pas armer. Voir src/risque.ts et PROMPT_BOT_MM_SIAM.md §8.2.');
}
process.exit(echecs === 0 ? 0 : 1);
