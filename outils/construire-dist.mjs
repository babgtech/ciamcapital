// Construit le dist/ destine a Hostinger, a servir sous
// https://ciamcapital.org/predictions/polymarket/
//
// 🔴 `predictions` AU PLURIEL. Le README a dit `prediction` au singulier
// jusqu au 02/12/2026 : la page a ete cherchee sur cinq chemins en 404 alors
// qu elle etait EN LIGNE. Le chemin ne sert a rien dans le build (il n est
// qu un commentaire et une ligne de sortie) — c est justement pour ca qu il
// pouvait rester faux sans que rien ne casse.
//
//   node outils/construire-dist.mjs https://api.ciamcapital.org
//
// Il n y a RIEN a transpiler : la page est une page. Ce script ne fait que
// trois choses — copier, ecrire la configuration, et REFUSER de produire un
// build qui contiendrait un secret.
import { mkdir, readFile, writeFile, rm, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';

const racine = new URL('../', import.meta.url);
const chemin = (u) => u.pathname.replace(/^\/([A-Za-z]:)/, '$1');
const SOURCE = chemin(new URL('web/', racine));
const DIST = chemin(new URL('dist/', racine));

const api = (process.argv[2] ?? process.env.API_BASE ?? 'https://api.ciamcapital.org').replace(/\/+$/, '');
const L = (...a) => console.log(...a);

if (!/^https:\/\//.test(api)) {
  // 🔴 Hostinger sert en HTTPS. Une page HTTPS ne peut PAS appeler une API en
  // HTTP : le navigateur bloque le contenu mixte, sans recours et sans erreur
  // visible pour l utilisateur. Autant le refuser ici.
  L(`🔴 L API doit etre en https:// — recu « ${api} ».`);
  L('   Une page Hostinger (HTTPS) ne peut pas appeler une API en clair.');
  process.exit(1);
}

await rm(DIST, { recursive: true, force: true });
await mkdir(DIST, { recursive: true });

// 1. La page. Elle s ecrit PLUS BAS : son lien vers config.js doit porter
// l empreinte du config qu on vient d ecrire (voir l etape 2 bis).
const page = await readFile(`${SOURCE}index.html`, 'utf8');

// 2. La configuration — la seule chose qui differe entre les deux hebergements.
const config = `// Genere par outils/construire-dist.mjs. Ne pas editer a la main.
// Destination : https://ciamcapital.org/predictions/polymarket/
//
// 🔴 AUCUN SECRET ICI. Le jeton est saisi par la personne devant l ecran et
// garde dans son navigateur ; il n est pas dans le site.
// ⚠️ Depuis Hostinger on parle a l API DIRECTEMENT : les chemins portent donc
// le prefixe \`v1/\`, la ou la page servie par le VPS passe par des relais nginx
// aux noms courts (\`flux\`, \`reglages\`, \`armer\`). Meme page, deux configs.
window.CIAM = {
  api: ${JSON.stringify(api)},
  chemin: 'v1/etat',
  cheminFlux: 'v1/flux',
  cheminReglages: 'v1/reglages',
  cheminArmer: 'v1/armer',
  jetonRequis: true,
  ou: 'Hostinger',
};
`;
await writeFile(`${DIST}config.js`, config, 'utf8');

// 2 bis. LE LIEN VERS config.js PORTE L EMPREINTE DE SON CONTENU.
//
// 🔴 MESURE DU 02/12/2026 : Hostinger sert `config.js` avec
// `Cache-Control: max-age=14400, must-revalidate` et un `expires` a +7 jours —
// MALGRE le `FilesMatch "\.(html|js)$"` du .htaccess, que l `index.html`, lui,
// obtient bien en `no-cache`. Un `config.js` modifie resterait donc invisible
// jusqu a 4 h, et le symptome est le PIRE possible : `window.CIAM` absent ou
// perime fait retomber la page sur son defaut code en dur
// (`jetonRequis: false`), donc PLUS AUCUN formulaire de jeton et un fetch de
// `etat.json` en 404. « Je ne vois pas ou mettre le jeton » — 02/12/2026.
//
// L `index.html` etant, lui, en `no-cache` des deux cotes, c est LUI qui porte
// l empreinte : une URL qui change ne peut pas etre servie depuis un cache.
const empreinte = createHash('sha256').update(config).digest('hex').slice(0, 8);
const BALISE = '<script src="config.js"></script>';
if (!page.includes(BALISE)) {
  // 🔴 Et la porte verifie que son injection A MORDU. Sans ca, un jour ou la
  // balise change de forme, ce script produirait un dist SANS empreinte, et
  // on retomberait exactement ici sans le savoir.
  L('🔴 web/index.html ne contient plus la balise `' + BALISE + '`.');
  L("   L empreinte de config.js ne peut pas y etre posee : le cache d Hostinger");
  L('   masquerait alors toute modification de la configuration.');
  // Comme la porte aux secrets plus bas : on ne laisse pas un demi-dist
  // derriere nous. Il ne contiendrait que config.js, et rien ne dirait a
  // celui qui televerse qu il manque la page et le .htaccess.
  await rm(DIST, { recursive: true, force: true });
  L('\n🔴 dist/ SUPPRIME, rien a televerser.');
  process.exit(1);
}
const pageAvecEmpreinte = page.replace(
  BALISE,
  `<script src="config.js?h=${empreinte}"></script>`,
);
await writeFile(`${DIST}index.html`, pageAvecEmpreinte, 'utf8');

// 3. Le .htaccess.
// ⚠️ Fichier CACHE : il est le premier a etre oublie lors d un televersement,
// et son absence ne casse rien de visible — elle laisse juste le dossier
// listable et la page en cache.
const htaccess = `# CIAM Capital — repere visuel. Genere par outils/construire-dist.mjs.
Options -Indexes

<IfModule mod_headers.c>
    Header always set X-Robots-Tag "noindex, nofollow, noarchive"
    Header always set X-Content-Type-Options "nosniff"
    Header always set X-Frame-Options "DENY"
    Header always set Referrer-Policy "no-referrer"
    # La page et sa configuration ne doivent JAMAIS etre servies depuis un
    # cache : sinon une mise a jour de l API n arrive jamais au navigateur.
    <FilesMatch "\\.(html|js)$">
        Header always set Cache-Control "no-cache, must-revalidate"
    </FilesMatch>
</IfModule>

<IfModule mod_mime.c>
    AddType text/html .html
    AddType application/javascript .js
</IfModule>
`;
await writeFile(`${DIST}.htaccess`, htaccess, 'utf8');

// ---------------------------------------------------------- LA PORTE
//
// 🔴 Un dist part sur un hebergement PUBLIC. On relit donc ce qu on vient
// d ecrire, et on refuse de livrer si un secret s y trouve. L epreuve ne
// porte pas sur ce qu on croit avoir ecrit, mais sur les octets produits.
const motifs = [
  [/0x[0-9a-fA-F]{64}/, 'une cle privee (0x + 64 hexa)'],
  [/POLYMARKET_PRIVATE_KEY/, 'le nom de la variable de cle privee'],
  [/API_JETON/, 'le nom de la variable du jeton'],
  [/Bearer\s+[A-Za-z0-9]{20,}/, 'un jeton en dur dans un en-tete'],
];
// Et les valeurs reelles, si un .env traine a cote.
const env = existsSync(chemin(new URL('.env', racine)))
  ? await readFile(chemin(new URL('.env', racine)), 'utf8')
  : '';
const valeurs = env
  .split(/\r?\n/)
  .map((l) => /^(POLYMARKET_PRIVATE_KEY|POLYMARKET_CLOB_SECRET|POLYMARKET_CLOB_PASSPHRASE|POLYMARKET_CLOB_API_KEY|API_JETON)=(.+)$/.exec(l.trim()))
  .filter(Boolean)
  .map((m) => [m[1], m[2]]);

let fautes = 0;
for (const nom of await readdir(DIST)) {
  const texte = await readFile(`${DIST}${nom}`, 'utf8');
  for (const [motif, quoi] of motifs) {
    if (motif.test(texte)) {
      L(`🔴 ${nom} contient ${quoi}`);
      fautes += 1;
    }
  }
  for (const [cle, valeur] of valeurs) {
    if (valeur.length > 8 && texte.includes(valeur)) {
      L(`🔴 ${nom} contient la VALEUR de ${cle}`);
      fautes += 1;
    }
  }
}
if (fautes > 0) {
  await rm(DIST, { recursive: true, force: true });
  L(`\n🔴 ${fautes} fuite(s) — dist/ SUPPRIME, rien a televerser.`);
  process.exit(2);
}

L('dist/ construit :');
for (const nom of await readdir(DIST)) {
  const t = await readFile(`${DIST}${nom}`, 'utf8');
  L(`  ${nom.padEnd(14)} ${String(t.length).padStart(6)} octets`);
}
L(`\n  API visee   : ${api}`);
L(`  destination : ciamcapital.org/predictions/polymarket/`);
L(`  config.js    : empreinte ${empreinte} (posee dans le lien de la page)`);
L('\n🟢 Aucun secret dans le build (4 motifs + les valeurs du .env local).');
L('⚠️  Televerser AUSSI le .htaccess : il est cache, et son absence ne casse');
L('    rien de visible — elle laisse le dossier listable et la page en cache.');
