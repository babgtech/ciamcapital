// Configuration de la page SERVIE PAR LE VPS.
//
// `outils/construire-dist.mjs` remplace ce fichier dans le dist destine a
// Hostinger. La page `index.html` est STRICTEMENT la meme dans les deux cas :
// seule cette configuration change.
//
// 🔴 Aucun secret ici, et aucun ailleurs dans le front. Sur le VPS, nginx
// relaie chacun de ces chemins vers l API en injectant le jeton cote serveur ;
// depuis Hostinger, le jeton est saisi par la personne devant l ecran.
//
// ⚠️ Chaque chemin ci-dessous doit avoir sa `location =` dans
// `deploiement/nginx-ciam.conf`. Un chemin ajoute ici sans son relais la-bas
// rend 404, et la page ne dira que « flux injoignable ».
window.CIAM = {
  /** Vide = meme origine, via le relais nginx. */
  api: '',
  /** L etat LENT : solde, bilan de la place, portes. Relais vers /v1/etat. */
  chemin: 'etat.json',
  /** Le flux LIVE du moteur, en SSE. Relais vers /v1/flux. */
  cheminFlux: 'flux',
  /** Lecture et ecriture des reglages. Relais vers /v1/reglages. */
  cheminReglages: 'reglages',
  /** L interrupteur du moteur. Relais vers /v1/armer. */
  cheminArmer: 'armer',
  /** Le relais porte deja l autorisation : rien a demander a l utilisateur. */
  jetonRequis: false,
  ou: 'VPS',
};
