// Configuration de la page SERVIE PAR LE VPS.
//
// `outils/construire-dist.mjs` remplace ce fichier dans le dist destine a
// Hostinger. La page `index.html` est STRICTEMENT la meme dans les deux cas :
// seule cette configuration change.
//
// 🔴 Aucun secret ici, et aucun ailleurs dans le front. Sur le VPS, nginx
// relaie /etat.json vers l API en injectant le jeton cote serveur ; depuis
// Hostinger, le jeton est saisi par la personne devant l ecran.
window.CIAM = {
  /** Vide = meme origine, via le relais nginx. */
  api: '',
  /** Chemin interroge. Sur le VPS c est le relais ; ailleurs, une route de l API. */
  chemin: 'etat.json',
  /** Le relais porte deja l autorisation : rien a demander a l utilisateur. */
  jetonRequis: false,
  ou: 'VPS',
};
