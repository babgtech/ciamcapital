// Prouve que le repere visuel n est PLUS public, et qu il repond par le tunnel.
//
//   node sondes/sonde-exposition.mjs
//   HOTE=ciam.ciamcapital.org IP=187.124.169.251 node sondes/sonde-exposition.mjs
//
// A quoi ca sert : le vhost du 8088 porte « le solde, les positions et la
// strategie », et le README le dit sans detour — « en HTTP le mot de passe
// voyage en clair, et il n y a AUCUN pare-feu sur cette machine ». Le tunnel
// Cloudflare et Access sont censes fermer les deux. Ce script le MESURE au lieu
// de le supposer, depuis n importe quelle machine, sans aucune cle.
//
// Trois mesures, et la premiere est celle qui compte :
//
//   1. http://<IP>:8088/ doit etre INJOIGNABLE. Tant qu il repond — meme 401 —
//      la page reste exposee a Internet et son mot de passe part en clair. La
//      bascule qui ferme : `listen 8088` -> `listen 127.0.0.1:8088` dans
//      deploiement/nginx-ciam.conf (le tunnel est en reseau hote, il atteint
//      donc toujours 127.0.0.1).
//   2. https://<HOTE>/ doit rendre l ecran de Cloudflare Access, JAMAIS la page.
//   3. https://<HOTE>/etat.json ne doit rien rendre sans authentification : ce
//      JSON porte le solde et les positions.
//
// 🔴 LE MARQUEUR EST LE TITRE DE LA PAGE, pas un code HTTP. Un 200 ne dit pas
//    si c est la page du bot ou l ecran d Access : on cherche donc la chaine
//    exacte de `web/index.html`. Une sonde qui se contenterait du code
//    resterait verte le jour ou Access serait retire.
const IP = process.env.IP ?? '187.124.169.251';
const HOTE = process.env.HOTE ?? 'ciam.ciamcapital.org';
const MARQUEUR = 'CIAM Capital';
const DELAI = Number(process.env.DELAI_MS ?? 6000);

const L = (...a) => console.log(...a);
let echecs = 0;

const dit = (ok, quoi, detail = '') => {
  if (!ok) echecs += 1;
  L(`${ok ? 'OK   ' : 'ECHEC'} ${quoi}${detail ? ` — ${detail}` : ''}`);
};

/** Rend la reponse, ou `null` si la connexion n a pas abouti. */
async function tirer(url, redirect = 'manual') {
  const stop = AbortSignal.timeout(DELAI);
  try {
    const r = await fetch(url, { redirect, signal: stop, headers: { accept: '*/*' } });
    const corps = await r.text().catch(() => '');
    return { code: r.status, vers: r.headers.get('location') ?? '', cf: r.headers.get('cf-ray') ?? '', corps };
  } catch (e) {
    return { erreur: String(e?.cause?.code ?? e?.name ?? e?.message ?? e) };
  }
}

L(`\n== Le repere visuel est-il encore public ? ==\n`);

// ── 1. Le port direct, qui ne doit plus repondre ──────────────────────────
const direct = await tirer(`http://${IP}:8088/`);
dit(
  direct.erreur !== undefined,
  `http://${IP}:8088/ est injoignable depuis Internet`,
  direct.erreur
    ? `connexion refusee (${direct.erreur}) — c est ce qu on veut`
    : `🔴 REPOND ENCORE (${direct.code}) : la page est exposee, et son mot de passe part en CLAIR`,
);

// ── 2. Le hostname du tunnel, qui doit tomber sur Access ──────────────────
const page = await tirer(`https://${HOTE}/`);
if (page.erreur !== undefined) {
  dit(false, `https://${HOTE}/ repond`, `🔴 injoignable (${page.erreur}) — tunnel ou DNS pas en place`);
} else {
  const versAccess = /cloudflareaccess\.com/.test(page.vers) || /cloudflareaccess\.com/.test(page.corps);
  const laPage = page.corps.includes(MARQUEUR);
  dit(
    versAccess && !laPage,
    `https://${HOTE}/ est garde par Cloudflare Access`,
    versAccess
      ? `${page.code} vers ${page.vers.slice(0, 60) || 'l ecran Access'}`
      : laPage
        ? `🔴 LA PAGE EST SERVIE SANS AUTHENTIFICATION (${page.code}) : le livre est public`
        : `${page.code}, ni Access ni la page — a regarder (cf-ray ${page.cf || 'absent'})`,
  );
}

// ── 3. Le JSON, qui porte le solde ────────────────────────────────────────
const etat = await tirer(`https://${HOTE}/etat.json`);
if (etat.erreur !== undefined) {
  dit(false, `https://${HOTE}/etat.json repond`, `🔴 injoignable (${etat.erreur})`);
} else {
  const ouvert = etat.code === 200 && /"solde"|"positions"|"strategie"/.test(etat.corps);
  dit(
    !ouvert,
    `https://${HOTE}/etat.json ne rend rien sans authentification`,
    ouvert ? `🔴 ${etat.code} AVEC LE SOLDE DEDANS` : `${etat.code}`,
  );
}

L(
  echecs === 0
    ? '\n✅ Rien n est joignable sans passer par Access, et le port direct est ferme.\n'
    : `\n🔴 ${echecs} point(s) a fermer.\n`,
);
process.exit(echecs === 0 ? 0 : 1);
