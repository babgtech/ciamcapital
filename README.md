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

⚠️ En HTTP le mot de passe voyage en clair, et il n'y a **aucun pare-feu** sur cette machine.
C'est provisoire : le jour où `ciamcapital.org` existe, basculer le vhost en 443 avec
Let's Encrypt et faire tourner le mot de passe.

## Ce qu'il reste

- [ ] **Simulateur de file** : rejouer les trames en suivant la position d'un ordre hypothétique
      dans la file, pour mesurer la probabilité d'être servi — et surtout celle de rester à une
      seule jambe. Rien n'avance avant ce chiffre.
- [ ] Règle de sortie de jambe seule, avec échéance dure avant l'expiration.
- [ ] Front de surveillance (Hostinger).
- [ ] Signature des ordres (EIP-712 + dérivation des identifiants L2). **Exige une clé privée
      dédiée** et l'adresse du proxy wallet ; rien de tout cela n'est requis avant.
