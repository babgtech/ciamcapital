// L API publique repond-elle, et refuse-t-elle bien ce qu elle doit refuser ?
//
//   node sondes/sonde-api-publique.mjs
//   API=https://api.ciamcapital.org node sondes/sonde-api-publique.mjs
//
// A quoi ca sert : `api.ciamcapital.org` est l adresse que le front Hostinger
// appelle (`outils/construire-dist.mjs`). Quatre choses peuvent casser sans
// qu une page vide ne dise laquelle, et cette sonde les separe. Lecture seule,
// AUCUN jeton : c est le point, elle verifie justement qu on est refuse.
//
// 🔴 LA MESURE 2 EST LA PLUS IMPORTANTE. Le vhost du 8088 injecte
//    `Authorization: Bearer <jeton>` cote serveur, parce qu il est prive. Si
//    cette injection se retrouvait un jour sur le vhost PUBLIC, `/v1/etat`
//    rendrait 200 sans jeton — le solde, les positions et la strategie ouverts
//    a qui connait l URL. Un 401 est donc le resultat ATTENDU, pas un echec.
const API = (process.env.API ?? 'https://api.ciamcapital.org').replace(/\/+$/, '');
const ORIGINE = process.env.ORIGINE ?? 'https://ciamcapital.org';
const DELAI = Number(process.env.DELAI_MS ?? 15000);

let echecs = 0;
const dit = (ok, quoi, detail = '') => {
  if (!ok) echecs += 1;
  console.log(`${ok ? 'OK   ' : 'ECHEC'} ${quoi}${detail ? ` — ${detail}` : ''}`);
};

/**
 * Les codes 5xx de Cloudflare nomment la panne mieux qu un message : les
 * traduire evite de chercher dans le code de l API ce qui est un probleme de
 * chemin reseau.
 */
const CF = {
  521: 'origine injoignable (nginx arrete, ou rien n ecoute en 443)',
  522: 'delai de connexion a l origine',
  525: 'poignee de main TLS refusee par l origine (vhost 443 absent ?)',
  526: 'certificat de l origine invalide — le mode Full (STRICT) l exige',
  530: 'erreur de tunnel / DNS cote Cloudflare',
};

async function tirer(chemin, init = {}) {
  try {
    const r = await fetch(`${API}${chemin}`, {
      ...init,
      signal: AbortSignal.timeout(DELAI),
    });
    return { code: r.status, h: r.headers, corps: (await r.text().catch(() => '')).slice(0, 200) };
  } catch (e) {
    return { erreur: String(e?.cause?.code ?? e?.name ?? e?.message ?? e) };
  }
}

console.log(`\n== ${API} ==\n`);

// ── 1. Le chemin reseau, de bout en bout ─────────────────────────────────
const sante = await tirer('/v1/sante');
if (sante.erreur !== undefined) {
  dit(false, 'l API est atteinte', `🔴 ${sante.erreur} — DNS absent, ou rien ne repond`);
} else if (CF[sante.code]) {
  dit(false, 'l API est atteinte', `🔴 ${sante.code} : ${CF[sante.code]}`);
} else {
  // 503 n est PAS un echec de chemin : l API repond, mais son etat est perime
  // (le collecteur ne tourne pas, ou n a rien releve depuis 2 min).
  dit(
    sante.code === 200 || sante.code === 503,
    'l API est atteinte et repond sur /v1/sante',
    sante.code === 503 ? '503 — joignable, mais son etat est PERIME' : `${sante.code}`,
  );
  dit(
    sante.h.get('cf-ray') != null,
    'la reponse passe bien par Cloudflare',
    sante.h.get('cf-ray') ? `cf-ray ${sante.h.get('cf-ray')}` : '🔴 aucun `cf-ray` : le nuage est GRIS (DNS-only)',
  );
}

// ── 2. 🔴 Sans jeton, rien ne sort ───────────────────────────────────────
const etat = await tirer('/v1/etat');
if (etat.erreur !== undefined) {
  dit(false, 'sans jeton, /v1/etat refuse', `🔴 ${etat.erreur}`);
} else {
  dit(
    etat.code === 401,
    'sans jeton, /v1/etat rend 401',
    etat.code === 200
      ? '🔴 200 SANS JETON : le solde et les positions sont PUBLICS'
      : `${etat.code}`,
  );
}

// ── 3. 🔴 LE PREFLIGHT, SUR CHAQUE ORIGINE QUI SERT REELLEMENT LA PAGE ───
//
// Hostinger sert la page sur `ciamcapital.org` ET sur `www.ciamcapital.org`,
// sans rediriger de l une vers l autre : les deux sont donc de vraies
// origines, et il faut les mesurer TOUTES LES DEUX. Cette sonde n en testait
// qu une, la nue — elle etait donc VERTE pendant que la page chargee avec le
// `www.` etait morte. Le navigateur ne disait que `Failed to fetch`, et la
// page `ETAT ILLISIBLE`, sans jamais nommer l origine. Mesure du 02/12/2026.
//
// 🔴 L autorisation est comparee a l IDENTIQUE (`aco === origine`), pas par
//    presence : une API qui reflechit n importe quelle origine passerait.
const ORIGINES = (process.env.ORIGINES ?? `${ORIGINE},https://www.ciamcapital.org`)
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

const preflight = (origine) =>
  tirer('/v1/etat', {
    method: 'OPTIONS',
    headers: {
      origin: origine,
      'access-control-request-method': 'GET',
      'access-control-request-headers': 'authorization',
    },
  });

for (const origine of ORIGINES) {
  const pre = await preflight(origine);
  if (pre.erreur !== undefined) {
    dit(false, `le preflight depuis ${origine} aboutit`, `🔴 ${pre.erreur}`);
    continue;
  }
  const aco = pre.h.get('access-control-allow-origin');
  dit(
    aco === origine,
    `le preflight autorise ${origine}`,
    aco == null
      ? '🔴 aucun `Access-Control-Allow-Origin` : la page chargee sur cette adresse dira `Failed to fetch`'
      : aco,
  );
  /**
   * 🔴 `fetch` FUSIONNE les en-tetes repetes en une seule chaine separee par
   *    des virgules. Une virgule ici veut donc dire DEUX en-tetes — nginx et
   *    l API ayant tous deux pose le leur — et un navigateur qui en voit deux
   *    refuse la reponse. La page resterait vide, sans erreur lisible.
   */
  if (aco) {
    dit(
      !aco.includes(','),
      `Access-Control-Allow-Origin n est pas en double pour ${origine}`,
      aco.includes(',') ? `🔴 deux en-tetes : « ${aco} »` : 'un seul',
    );
  }
}

// ── 4. 🔴 ET UNE ORIGINE ETRANGERE DOIT ETRE REFUSEE ─────────────────────
//
// Sans cette mesure, la precedente passerait au vert sur une API devenue
// permissive (`*`, ou une origine reflechie sans controle) : n importe quel
// site pourrait alors lire le solde et les positions depuis le navigateur de
// la personne qui a saisi son jeton.
const INTRUSE = 'https://origine-non-autorisee.invalid';
const intrus = await preflight(INTRUSE);
if (intrus.erreur !== undefined) {
  dit(false, 'le preflight d une origine etrangere aboutit', `🔴 ${intrus.erreur}`);
} else {
  const aco = intrus.h.get('access-control-allow-origin');
  dit(
    aco == null,
    'une origine etrangere est REFUSEE',
    aco == null ? 'aucun en-tete, comme attendu' : `🔴 autorisee : « ${aco} »`,
  );
}
console.log(
  echecs === 0
    ? '\n✅ Le front peut appeler cette API, et elle ne donne rien sans jeton.\n'
    : `\n🔴 ${echecs} point(s) a regler.\n`,
);
process.exit(echecs === 0 ? 0 : 1);
