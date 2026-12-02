# CIAM Capital — Polymarket

Moteur d'**ensembles complets** sur Polymarket : acheter YES **et** NO en maker, pour une
somme inférieure à 1,00 $. Un ensemble complet (1 YES + 1 NO) paie 1,00 $ à la résolution
quoi qu'il arrive — **aucun risque directionnel**.

Node ≥ 24 : `WebSocket` et l'exécution directe des `.ts` sont natifs — rien à transpiler,
aucun bundler. **Deux dépendances, et deux seulement** : `@polymarket/client` + `viem`,
pour signer les ordres. Node n'a ni keccak256 (son `sha3-256` est un autre algorithme) ni
signature secp256k1 Ethereum : l'EIP-712 est hors de portée de la stdlib. Tout le reste —
sondes, collecteur, analyse — ne dépend de rien.

## Ce qui est mesuré (30 novembre 2026)

Marchés `btc-updown-5m-*` (« Bitcoin Up or Down », bornes de 5 minutes).

| Fait | Valeur | Source |
|---|---|---|
| Marge maker (1 − achatYES − achatNO) | **positive 100 % du temps** | 25 479 observations, 3 marchés |
| Marge, marché calme | **exactement 1 cent** | idem |
| Marge, phase finale | 1c 75 %, 2c 12 %, 3c 6 %, … jusqu'à **13c** | idem |
| Marge taker (prendre les deux ventes) | **−1,05 cent en moyenne**, jamais positive | 20 relevés |
| Frais | **`fee_rate_bps = "0"`** | 472 échanges réels, 8 798 USDC |
| Profondeur au meilleur des deux achats | **médiane 72 paires** (max 1615) | 25 479 observations |
| Pas de prix / taille mini | 0,01 / 5 parts | API |
| Mouvement du sous-jacent | plat à 0,50 ~4 min, puis effondrement ; **26,5 cents en 1 min** | historique 1 min |
| Latence REST (ce PC) | 76–137 ms | 44 relevés |
| Débit du flux WSS | **373 trames/s, ~15 Go/jour** en brut | 25 955 trames |

Conséquences directes :

- Le **taker est structurellement perdant** : « maker sur les deux jambes » n'est pas une
  préférence, c'est la condition d'existence du gain.
- Les **frais sont nuls**, donc la marge d'un cent est entièrement acquise. Le champ
  `maker_base_fee = 1000` de l'API est un drapeau, pas un taux — ne pas le lire comme 10 %.
- La marge **s'élargit dans la phase violente**, c'est-à-dire exactement quand le risque de
  jambe est maximal. C'est le cœur du compromis à régler.
- 1 $ par cycle demande ~100 paires, au-dessus de la médiane du haut de carnet (72) : il
  faudra **plusieurs marchés simultanés** (3 à 4 sont toujours ouverts) ou les fenêtres larges.

## Le risque, nommé

🔴 **Le risque de jambe.** Les deux achats sont postés ; un seul est servi. On se retrouve nu
sur une jambe dans un marché qui bouge de 26 cents la minute. On chassait 1 cent, on peut en
perdre 50. **Le bot se juge sur sa vitesse à sortir d'une jambe seule, pas à entrer.**

Et l'on **rejoint** la file derrière la profondeur existante. Que la marge existe ne dit pas
qu'on sera servi des deux côtés : **c'est la seule inconnue qui reste**, et elle se mesure en
rejouant les trames enregistrées, pas en engageant de l'argent.

## Structure

```
sondes/     sondes ponctuelles en lecture seule (aucune clé)
src/place.ts        adresses, constantes mesurées, découverte des marchés, calcul des marges
src/enregistreur.ts enregistre le flux WSS BRUT + rapport de découverte du protocole
src/analyser.ts     rejoue un enregistrement : frais réels, distribution de la marge, profondeur
src/collecteur.ts   COLLECTE CONTINUE : agrégat par minute + trames compactes gzippées, /sante
sondes/connecter.mjs  connecte le compte et dérive les identifiants CLOB (ne passe aucun ordre)
sondes/sonde-compte.mjs       type de portefeuille, soldes, bilan réel — sans aucune clé
sondes/sonde-approbations.mjs les approbations du CLOB, lues sur la chaîne
donnees/    enregistrements .jsonl (gitignorés)
  agregat/<jour>.jsonl       une ligne par marché et par minute. Minuscule, gardé pour toujours.
  trames/<jour>T<h>.jsonl.gz deltas de carnet + échanges, ~720 Mo/jour, purgés à 14 jours.
web/        la page de surveillance + etat.json (écrit par src/etat.ts)
```

## Le compte, et les deux pièges de l'authentification

Compte `0x78853bc7…04e04f` : **Proxy Wallet legacy** (Magic Link, créé le 02/02/2026), donc
**pas de Session Keys** — celles-ci n'existent que sur les Deposit Wallets (à partir du
04/05/2026). Le bot travaille donc avec la **clé maîtresse**, qui peut retirer les fonds :
`.env` en `0600`, jamais au dépôt, **jamais dans une couche d'image Docker**.

🔴 **Le SDK accepte n'importe quelle clé pour n'importe quel portefeuille.** Il classe par
dérivation d'adresse, sans un seul appel à la chaîne, et retombe en silence sur
`{ signerType: SESSION_KEY, walletType: DEPOSIT_WALLET }` quand rien ne correspond. Or
`walletType` choisit le **type de signature des ordres** : une mauvaise clé ne lève rien,
elle signe faux. Et la porte évidente — comparer `client.account.wallet` à l'adresse
demandée — compare l'entrée à elle-même. **La porte se pose sur `signerType === 'OWNER'`.**

🔴 **Ne jamais appeler `setupTradingApprovals()`.** Son `isFullyApproved: false` vient d'une
seule chose ici : le pUSD non approuvé à `perpsDepositContract` (`0xDCa4af75…17d2`). L'appeler
donnerait une autorisation **illimitée sur tout le solde** à un contrat de perps qu'on
n'utilise pas. Le verdict utile est `sondes/sonde-approbations.mjs`, qui lit la chaîne et ne
juge que les contrats du CLOB — et ils sont **tous en place**.

Méthode suivie : **enregistrer brut, puis découvrir**. Un parseur écrit contre une doc supposée
mentirait en silence ; `src/analyser.ts` est écrit contre des trames réelles.

## Commandes

```bash
node sondes/sonde-ensemble-complet.mjs   # la marge YES+NO, en direct
node src/enregistreur.ts 180             # enregistre 180 s de flux
node src/analyser.ts donnees/brut-*.jsonl
```

## Déploiement

Sur le **VPS Hostinger de BOLO** (`187.124.169.251`), en pile **séparée**. Le montage de BOLO
est décrit dans `C:\bolo\CLAUDE.md` §6 ; celui-ci en reprend la forme sans y toucher.

| | |
|---|---|
| Dépôt | `github.com/babgtech/ciamcapital`, branche `master` |
| Registry | `ghcr.io/babgtech/ciamcapital-collecteur`, déployé **par digest** |
| CI | `.github/workflows/collecteur.yml` |
| Runner | `actions.runner.babgtech-ciamcapital.ciam-vps` (second runner, `/root/actions-runner-ciam`) |
| Cible | `/var/www/ciamcapital`, projet compose `ciam` |
| Santé | `http://127.0.0.1:8091/sante` — **loopback uniquement** |

Le workflow démarre l'image candidate **à côté** de la prod sur le 8092, sans volume monté,
et attend un `200` sur `/sante`. Comme `/sante` rend **503 tant qu'aucune trame n'est
arrivée**, un conteneur qui démarre mais ne reçoit rien ne passe pas la porte — et la prod
reste sur l'ancienne image. Le job vérifie ensuite que `/api/v1/health` de BOLO répond
toujours : cette pile partage la machine avec une production, on le contrôle au lieu de
l'espérer.

⚠️ Ce VPS porte la production de BOLO, et Browserless y consomme du CPU — ce qui se paie en
latence. Choix assumé. **Le collecteur ne lit aucune clé** ; seul `src/etat.ts` en a besoin.

🟢 **Le VPS est 2,6× plus proche de la place que le poste de travail** (mesuré par
`sondes/sonde-latence.mjs`, 20 échantillons) : `clob /time` 32 ms contre 83, première trame
WSS 103 ms contre 379. Ne pas relancer le passeur d'ordres depuis Windows « pour tester ».

## Le repère visuel

`http://187.124.169.251:8088/` — utilisateur `ciam`, mot de passe dans `/root/ciam-acces.txt`
sur le VPS. Cinq vérifications, le solde, le PnL, la stratégie, les marges par marché avec
l'histogramme de la minute, et l'état du collecteur. Rafraîchi toutes les 10 s.

| pièce | rôle |
|---|---|
| `src/etat.ts` | tourne en boucle sur le VPS, écrit `web/etat.json` (écriture **atomique**) |
| `web/index.html` | page autonome, ne lit que `etat.json` |
| `deploiement/nginx-ciam.conf` | vhost sur le **8088**, `auth_basic`, `noindex` |

🔴 **La clé ne descend jamais dans le navigateur.** Lire le solde et les positions demande une
requête signée : c'est `src/etat.ts` qui la fait, côté serveur, et la page ne lit qu'un JSON
déjà calculé. La CI vérifie à chaque déploiement qu'**aucun secret de `secrets.env` n'apparaît
dans `etat.json`**, et que le fichier a moins de 90 s.

🔴 **La page n'est pas publique** : elle montre le solde, les positions et la stratégie. Et le
nginx du VPS sert la production de BOLO — le workflow pose le vhost, lance `nginx -t`, et ne
recharge **que** si le test est vert, sinon il restaure le fichier précédent et échoue.

🔴 **Le `htpasswd` doit être lisible par le WORKER nginx, et cette asymétrie a tué la page le
2 décembre 2026.** `include /etc/nginx/ciam-jeton.conf` est lu par le **maître**, qui est root :
un `0640 root:root` lui va très bien. `auth_basic_user_file`, lui, est ouvert par le **worker**
(`www-data`) à **chaque requête** — le même mode y donne
`[crit] open() … failed (13: Permission denied)` et nginx rend **500**, ni 403 ni 401. Remède :
`chown root:www-data /etc/nginx/ciam.htpasswd && chmod 640` ; aucun reload n'est nécessaire.

⚠️ **Et le symptôme se cache.** **Sans** identifiants, nginx rend 401 **sans jamais ouvrir le
fichier** : une sonde non authentifiée est donc verte sur une page morte. La porte honnête est
`curl -u x:y /etat.json` — avec de **faux** identifiants nginx ouvre vraiment le fichier, donc
un **500** y signifie « illisible », et le savoir ne demande aucun mot de passe. La CI pose
cette porte, et répare les droits à chaque déploiement.

🔴 **Le jeton du relais se DÉRIVE de `secrets.env`, il ne se tape pas.** Le 2 décembre 2026,
`/etc/nginx/ciam-jeton.conf` datait de la veille et ne correspondait plus à `API_JETON` : le
relais rendait **401**, et la page — qui se croyait alors servie par Hostinger — réclamait un
jeton à la personne devant l'écran **pour une panne de serveur**. Deux corrections : la CI
resynchronise ce fichier à chaque déploiement (elle n'invente aucun secret, elle propage celui
qui existe déjà), et la page **ne demande plus rien** quand `jetonRequis` est `false` — elle dit
« le relais nginx n'a pas de jeton valide ». À la main, si besoin :

```sh
printf 'proxy_set_header Authorization "Bearer %s";\n' \
  "$(grep -E '^API_JETON=' /var/www/ciamcapital/secrets.env | cut -d= -f2-)" \
  > /etc/nginx/ciam-jeton.conf
chmod 640 /etc/nginx/ciam-jeton.conf && nginx -t && nginx -s reload
```

⚠️ Celui-ci **exige un reload** — un `include` est lu au chargement de la configuration, à
l'inverse du `htpasswd`, ouvert à chaque requête. Et un `$` dans le jeton ferait lire une
**variable** à nginx : `nginx -t` échouerait sur « unknown variable ».

🔴 **Et la page se servait en cache, ce qui a masqué les deux corrections ci-dessus.** Le vhost
du 8088 ne posait **aucun** en-tête de cache sur le HTML — alors que le `.htaccess` du dist
Hostinger, lui, en pose un — donc Chrome gardait l'ancienne page, et l'ancien défaut avec : un
correctif déployé semblait « ne rien changer ». Le `location /` porte maintenant
`Cache-Control: no-cache, must-revalidate`, et la CI le vérifie **sans identifiants** (`always`
pose l'en-tête même sur le 401). ⚠️ Les quatre en-têtes de sécurité y sont **répétés** : dès
qu'une `location` porte un `add_header`, elle n'hérite plus d'aucun de ceux du bloc `server`.

🔴 **Et la porte de ce no-cache a d'abord été rouge sur un déploiement SAIN.** `nginx -s reload`
n'est pas bloquant : il envoie SIGHUP, le maître relit la configuration — en rouvrant au passage
**tous les certificats des vhosts de BOLO** — puis démarre ses nouveaux workers ; et jusque-là **les
anciens répondent encore, avec l'ancienne configuration**. La porte, posée juste après le
rechargement, a donc interrogé la génération précédente : mesuré 13 min plus tard sur la même
machine et **sans aucun redéploiement**, l'en-tête était bien là.

⚠️ **Et c'est l'autre porte qui l'avait masquée** : celle du `htpasswd` lit un **fichier** à chaque
requête, donc l'ancien worker lui donne la **même** réponse — seule une porte posée sur la
**configuration** peut voir cette course. Depuis 013, le no-cache est donc vérifié **en premier**,
par une attente bornée (30 × 1 s) qui sert de **barrière** : dès qu'elle mord, la génération qui
répond est la nouvelle, et tout ce qui suit interroge la bonne. Elle n'en est pas plus indulgente
— si le vhost ne posait pas l'en-tête, **aucune** génération ne le poserait jamais et la boucle
irait au bout. Un `::warning::` nomme l'attente dès qu'il a fallu plus d'un essai, pour qu'un
reload qui traîne se voie au lieu d'être absorbé.

**Règle générale** : une assertion qui porte sur ce que dit la **configuration** nginx doit attendre
que le rechargement ait pris ; une assertion qui porte sur un **fichier** lu à chaque requête
(`htpasswd`) ou sur un **amont** (`127.0.0.1:8090`) n'a pas ce besoin — et c'est exactement ce qui
rend la première seule capable de voir la course.

⚠️ En HTTP le mot de passe voyage en clair, et il n'y a **aucun pare-feu** sur cette machine.
C'est provisoire, et la suite n'est **plus** « basculer en 443 avec Let's Encrypt » : voir les
deux sections ci-dessous.

## L'API publique : `api.ciamcapital.org`, derrière Cloudflare

C'est **la voie retenue** (1er décembre 2026, « connectons le nom de domaine d'abord pour les
api comme on a fait avec bolo »). Le repère visuel du 8088 reste privé ; ce hostname-ci sert
**l'API** (`src/api.ts`, 8090), pour que la page hébergée chez Hostinger puisse l'appeler.

**Mesuré le 2 décembre 2026** :

| mesure | résultat |
|---|---|
| NS de `ciamcapital.org` | `liz` / `randall.ns.cloudflare.com` — la zone est passée |
| `api.ciamcapital.org` | résout vers Cloudflare, `CF-RAY` présent ⇒ **nuage orange** |
| `GET /v1/sante` | **526** — Cloudflare atteint l'origine, mais refuse son certificat |
| `openssl s_client -servername api.ciamcapital.org` sur `187.124.169.251:443` | `CN=api.bolomarket.app` (Let's Encrypt, expire le 11 janvier 2027) |

🔴 **Le 526 est donc attendu, et il nomme sa propre cause** : le vhost dédié n'est pas encore
posé, donc le 443 du VPS répond avec le certificat du **vhost par défaut, celui de BOLO**, et
`Full (strict)` refuse un nom qui ne correspond pas. Ce n'est ni le DNS, ni le mode TLS.

🔴 **Full (strict) + certificat Origin, et surtout pas le `Flexible` de BOLO.** Le `Flexible`
d'`api.bolomarket.app` est une **contrainte** de son ALB AWS qui n'écoute qu'en HTTP:80, pas un
choix. Ici l'origine est à nous : en Flexible, le jeton `Bearer` à l'aller et le solde au retour
repasseraient **en clair** entre Cloudflare et le VPS. Les raisons de préférer un certificat
Origin à Let's Encrypt, et le détail du vhost, sont dans l'en-tête de
`deploiement/nginx-api-ciam.conf`.

### L'ordre des gestes

1. **Le certificat Origin se pose à la main, en root, AVANT le premier push** —
   `/etc/ssl/cloudflare/ciamcapital.org.{pem,key}`, `chmod 600`. 🔴 La CI ne doit **jamais**
   connaître une clé privée (même règle que le `htpasswd` du 8088).
2. `git push origin master`. Le workflow pose alors le vhost **seulement si ces deux fichiers
   existent** — sinon il rend un `::warning::` et ne touche à rien. ⚠ C'est délibéré : un
   `ssl_certificate` qui pointe un fichier absent fait échouer `nginx -t`, donc un retour
   arrière à **chaque** déploiement, et le rouge tomberait sur le collecteur.
3. `node sondes/sonde-api-publique.mjs` doit être vert sur ses quatre points : chemin réseau,
   `cf-ray` présent, **401 sans jeton**, et `Access-Control-Allow-Origin` **pas en double**.
   Ligne de base du 2 décembre 2026 : **3 échecs** (526, et aucun en-tête CORS).
4. **Puis le front** : `node outils/construire-dist.mjs https://api.ciamcapital.org`, et
   téléverser `dist/` dans `public_html/predictions/polymarket/`.
   🔴 **`predictions` AU PLURIEL** — ce README a dit `prediction` au singulier jusqu'au
   2 décembre 2026, et ça a fait chercher la page sur **cinq chemins en 404** alors qu'elle
   était déjà en ligne. Le chemin n'est nulle part dans le code — d'où le fait qu'il ait pu
   rester faux sans rien casser.

   🟢 Mesuré le 2 décembre 2026 : `https://ciamcapital.org/predictions/polymarket/` rend
   **200** (21 437 o, l'`index.html` exact), `config.js` **389 o**, les quatre en-têtes de
   sécurité **et** `Cache-Control: no-cache` sont servis — donc le `.htaccess` **caché** est
   bien passé — et `.htaccess` lui-même rend **403**. CORS vérifié depuis cette origine :
   `Access-Control-Allow-Origin: https://ciamcapital.org`, preflight **204**, `authorization`
   autorisé, **un seul** en-tête.

⚠️ `API_JETON` **vide, ou de moins de 24 caractères** ⇒ `src/api.ts` **REFUSE DE DÉMARRER**
(`process.exit(1)`) : il ne sert pas « tout en 401 », il ne sert rien du tout. Le jeton vit dans
`secrets.env` sur le VPS, et la CI le signale en `::warning::` s'il manque. Aucune coordonnée du
jeton n'est injectée par ce vhost : la personne devant l'écran apporte le sien
(`jetonRequis: true` dans son `config.js`).

**Où le lire**, puisqu'il n'est ni au dépôt ni dans le `.env` de poste (vérifié : aucune ligne
`API_JETON` côté Windows) — sur le VPS, l'un ou l'autre, c'est la **même** valeur depuis 012 :

```sh
grep '^API_JETON=' /var/www/ciamcapital/secrets.env | cut -d= -f2-
sed -n 's/.*Bearer \(.*\)";/\1/p' /etc/nginx/ciam-jeton.conf
```

Collé dans le formulaire, il est gardé dans `localStorage['ciam.jeton']` de **ce** navigateur
et repart en `Authorization: Bearer`. Il n'est jamais dans le site, et « Oublier le jeton de ce
navigateur » l'efface.

## Écarté : le tunnel Cloudflare, et Access à la place du mot de passe

🔴 **Cette voie a été ABANDONNÉE le 1er décembre 2026** devant la friction de l'onboarding Zero
Trust (nom d'équipe, plan, **moyen de paiement réclamé même en Free**) : « c'est nécessaire
vraiment ? passons ça et faisons l'essentiel ». Le service `tunnel` du `docker-compose.yml`
reste écrit mais **inerte** — la CI ne le démarre pas, et aucun jeton n'a été posé. Ce qui suit
est conservé pour le jour où on le reprendra ; **rien ici n'est à faire aujourd'hui**.

Le service `tunnel` du `docker-compose.yml` ouvre une connexion
**sortante** vers Cloudflare, qui lui renvoie le trafic de `ciam.ciamcapital.org`. Donc
**aucun port de plus**, et l'IP du VPS reste invisible.

🔴 **`network_mode: host`, et c'est ce qui rend le montage sûr.** La parade naturelle au
« aucun pare-feu » serait `ufw` — mais l'activer sur la machine qui porte la **production de
BOLO** sans `ufw allow 22` coupe le SSH. En réseau hôte, `cloudflared` atteint
`127.0.0.1:8088` : le vhost peut donc repasser en **`listen 127.0.0.1:8088`** et devenir
injoignable depuis Internet **sans toucher au réseau de la machine**.

**L'état de départ, mesuré** (`node sondes/sonde-exposition.mjs`, 1er décembre 2026) :
`http://187.124.169.251:8088/` répond **401** — la page est exposée — et
`ciam.ciamcapital.org` n'existe pas encore (`ENOTFOUND`). Le domaine est chez **Hostinger**
(`lunar/solar.dns-parking.com`), pas chez Cloudflare.

### L'ordre des gestes, et il compte

1. **Le domaine passe sous Cloudflare.** *Add a site* → `ciamcapital.org` → Free. Vérifier que
   le scan a bien repris l'existant **avant** de changer les NS chez Hostinger :
   `A 147.79.116.176` + `A 77.37.50.152`, les deux `AAAA` (`2a02:4780:37:7696:…3d01` et
   `2a02:4780:2a:bf61:…e6eb`), `MX 0 .` (null MX) et `TXT v=spf1 -all`.
   ⚠ Ce domaine **n'a aucun mail** (null MX + SPF `-all`) : c'est ce qui rend la bascule peu
   risquée. Ne pas « compléter » ces deux lignes au passage.
2. **Créer le tunnel** : Zero Trust → Networks → Tunnels → *Create a tunnel* → `cloudflared`.
   Copier le jeton et le poser **sur le VPS uniquement**, dans `secrets.env` (`0600`, uid 1000,
   hors dépôt, hors image) : `TUNNEL_TOKEN=eyJhIjoi…`.
   🔴 **Jamais dans le `.env`** : la CI le réécrit à chaque déploiement.
3. `docker compose up -d tunnel`, puis vérifier **Healthy** dans le dashboard.
4. **La route publique se déclare dans le dashboard**, pas dans un fichier : hostname
   `ciam.ciamcapital.org` → service `http://127.0.0.1:8088`. Deux sources de vérité pour une
   même route se lisent en 502 le jour où elles divergent.
5. **Access AVANT de donner l'URL à qui que ce soit** : Zero Trust → Access → Applications →
   *Add a self-hosted application* → ce hostname → policy *Allow* sur son e-mail, méthode
   **One-time PIN**. C'est ce qui remplace `auth_basic`.
6. **Puis seulement** fermer le port : `listen 8088` → `listen 127.0.0.1:8088` (et son `[::]`)
   dans `deploiement/nginx-ciam.conf`, `nginx -t`, reload. Le tunnel continue de servir.
   ⚠ **Dans cet ordre.** Fermer avant l'étape 5 coupe le seul accès ; retirer `auth_basic`
   avant l'étape 6 rend la page publique.
7. `node sondes/sonde-exposition.mjs` doit être **vert sur les trois points** : port direct
   injoignable, hostname gardé par Access, `/etat.json` muet sans authentification.
8. Une fois le tout vert, `auth_basic` peut sauter du vhost (Access est la seule porte), et le
   mot de passe de `/root/ciam-acces.txt` n'a plus de rôle.

⚠️ **L'image du tunnel est à épingler par digest**, comme celle du collecteur — ce dépôt ne
déploie pas un `latest` qui bouge. Après le premier tir :
`docker image inspect --format '{{index .RepoDigests 0}}' cloudflare/cloudflared:latest`, puis
`IMAGE_TUNNEL=cloudflare/cloudflared@sha256:…` dans le `.env`.

⚠️ **Pas de `healthcheck` sur ce conteneur** : l'image ne porte ni shell ni client HTTP, donc
toute commande de test échouerait et ferait passer un tunnel **sain** pour malade.

⚠️ **La CI ne démarrera pas ce service, et c'est voulu** — vérifié dans `collecteur.yml` :
elle copie le `docker-compose.yml` puis lance `docker compose up -d --force-recreate
collecteur api`, en **nommant** les services et **sans** `--remove-orphans`. Le tunnel se
lance donc **une fois à la main** (`docker compose up -d tunnel`), un déploiement ne le
redémarre pas, et son `restart: unless-stopped` le ramène après un reboot du VPS. 🔴 Le
lancer **avant** d'avoir posé `TUNNEL_TOKEN` le ferait redémarrer en boucle.

## Ce qu'il reste

- [ ] **Simulateur de file** : rejouer les trames en suivant la position d'un ordre hypothétique
      dans la file, pour mesurer la probabilité d'être servi — et surtout celle de rester à une
      seule jambe. Rien n'avance avant ce chiffre.
- [ ] Règle de sortie de jambe seule, avec échéance dure avant l'expiration.
- [ ] **Poser le vhost de l'API** : certificat Origin en place, puis `git push origin master`,
      puis `node sondes/sonde-api-publique.mjs` vert sur ses quatre points.
- [x] **Front de surveillance (Hostinger)** : **en ligne** le 2 décembre 2026 sous
      `public_html/predictions/polymarket/` (**pluriel**), `.htaccess` compris. Le jeton se
      saisit dans la page — voir « Où le lire » plus haut.
- [ ] **Le 8088 reste en clair derrière `auth_basic`**, le tunnel étant écarté. Dette connue :
      aucun pare-feu sur la machine, donc le port est public. À reprendre si la page privée
      doit sortir du poste de Raoul.
- [ ] Signature des ordres (EIP-712 + dérivation des identifiants L2). **Exige une clé privée
      dédiée** et l'adresse du proxy wallet ; rien de tout cela n'est requis avant.
