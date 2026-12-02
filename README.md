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

## 🔴 LA LATENCE N'EST PAS LE GOULOT. LA PLACE DANS LA FILE L'EST.

Demande du 2 décembre : « acheter et revendre le plus rapidement possible, en moins d'une
milliseconde, une latence à presque zéro ». Voici ce que la mesure dit, et c'est l'inverse de
l'intuition.

**Le plancher n'est pas notre code.** Signer coûte **2,4 ms** (local). L'aller-retour réseau vers
la place coûte **~32 ms depuis le VPS**. « Moins d'une milliseconde » n'est donc pas atteignable,
par aucun code. Ce qui l'est : réagir en ~32 ms, et la vente est **pré-signée** dès que l'achat
est posé pour qu'il ne reste plus que l'envoi (mesuré en marche : 1,9 à 3,1 ms de signature).

**Mais la vitesse ne sert à rien ici, et c'est le point.** Mesuré le 2 décembre sur un marché
réel, en mode aller-retour, montant 10 $ :

| | |
|---|---|
| achat posé au meilleur achat (`decalageTicks: 0`) | **634 parts devant nos 19** |
| sur l'autre marché, même instant | **906 parts devant nos 20** |

🔴 **À 0 ms on serait toujours 634 parts derrière.** La priorité est prix-puis-temps : aucune
vitesse d'exécution ne fait remonter dans une file — **seul le prix le fait**. Le bot ne perd pas
une course, il est au bout d'une queue.

**Et sur ces marchés, il n'y a pas de place pour améliorer.** Relevé des quatre jambes au même
instant : `0,49 / 0,50`, `0,50 / 0,51`, `0,50 / 0,51`, `0,49 / 0,50` — **un cent d'écart partout**.
Améliorer l'achat d'un cent, c'est devenir la meilleure vente, donc **croiser** : `postOnly` le
refuse, et à juste titre. Il n'existe donc, sur un carnet à un tick d'écart, **aucune position
maker qui ne soit pas le fond d'une file de 600 parts**. La seule entrée est d'être taker — ce qui
coûte 1,25 cent la part et détruit un spread de 1 cent.

🟢 **Ce qui marche, quand le carnet le permet** : sur un écart de 2 cents, `decalageTicks: -1`
place l'achat **en tête de file** (mesuré : `EN TETE DE FILE`, 0 part devant nous) et la vente au
niveau de la meilleure vente. C'est la seule configuration qui peut être servie, et le moteur la
trouve tout seul — il refuse d'ouvrir quand l'écart ne la permet pas, au lieu de poser une vente
au-dessus du marché où personne ne viendra.

⚠️ **Et le mode à blanc a une limite qu'il faut connaître** : notre ordre n'est pas vraiment au
carnet, donc en améliorant, les vendeurs continuent de frapper l'ancien meilleur achat. Une règle
de remplissage en « prix exact » ne verrait jamais rien (mesuré : 0 remplissage en 5 minutes en
tête de file). `PlaceEnFile` compte donc les échanges que le taker aurait **traversés** —
règle **optimiste**, qui suppose que notre présence redirige le flux vers nous. En vrai, se poser
dans l'écart invite les autres à nous sur-enchérir en quelques millisecondes.

## Le risque, nommé

🔴 **Le risque de jambe.** Les deux achats sont postés ; un seul est servi. On se retrouve nu
sur une jambe dans un marché qui bouge de 26 cents la minute. On chassait 1 cent, on peut en
perdre 50. **Le bot se juge sur sa vitesse à sortir d'une jambe seule, pas à entrer.**

Le moteur le traite en **hybride** (décision de Raoul, 2 décembre 2026) : les deux jambes en
maker ; si une seule est servie, on **prend** la jambe opposée — mais seulement si l'opération
reste gagnante frais takers déduits. Sinon on coupe à l'échéance.

🔴 **Et le gain d'une complétion ne dépend PAS de la marge visée à l'entrée**, mais du prix
auquel la jambe opposée se laisse prendre **maintenant** :
`gain = 1 − prixPayé − prixOpposé − 0,05 × prixOpposé × (1 − prixOpposé)`. « La marge était de
2 cents donc compléter paie » est faux si le carnet a bougé entre-temps. La formule vit dans
`src/reglages.ts`, avec les réglages, parce qu'elle décide d'engager de l'argent.

## ⚠️ LE VERDICT CI-DESSOUS A ÉTÉ MESURÉ SUR UN BOT QUI NE RE-COTAIT PAS

**À relire avec ça en tête.** Les deux tirs du simulateur posaient l'ordre **une seule fois** et
attendaient l'échéance. Or c'était précisément le défaut : un ordre posé une fois est **laissé sur
place**, le marché s'en éloigne de 26,5 cents la minute, et plus rien ne se traite à son prix.
« File parcourue 0 % » ne disait pas « la file ne bouge pas » — ça disait **« nous ne sommes plus
au marché »**.

Le re-cotage existe depuis la brique 021 (`requoterSiDeriveTicks`). Mesuré en marche le
2 décembre : l'ordre a suivi le contact de `0,49` à `0,50`, et la profondeur devant nous est
passée de **959 → 238 → 10 parts**, l'intervalle affichant `0 à 10`. **Le verdict doit donc être
re-mesuré avec le re-cotage actif**, et le plus simple est de laisser le moteur **à blanc** sur le
VPS pendant une heure : il décide, suit la file et journalise tout sans engager un dollar.

⚠️ Nuance qui reste : ces 10 parts ont disparu par **annulation**, pas par échange — la borne
pessimiste n'a pas bougé. Être en tête d'une file où rien ne se traite ne sert à rien. C'est ce
que le tir d'une heure doit trancher.

## 🔴 LA MESURE QUI CONTREDIT LA STRATÉGIE (2 décembre 2026) — sans re-cotage

L'inconnue qui restait — « sera-t-on servi des deux côtés ? » — est **mesurée**, par
`src/simuler-file.ts`, qui pose des paires **hypothétiques** et suit leur place dans la file
réelle. Aucun ordre, aucune clé. Les deux tirs, 24 minutes, ~833 000 trames :

| configuration | occasions évaluées | paires posées | servies des 2 côtés | file parcourue |
|---|---|---|---|---|
| `decalageTicks: 0` (au meilleur achat) | 5 marchés | 5 | **0** | **0 %** |
| `decalageTicks: -1` (on améliore d'un tick) | **3 308** | **0** | — | — |

🔴 **Au meilleur achat, on n'est jamais servi.** Pas une paire sur 5 marchés complets, et surtout
**« file parcourue 0 % »** : pas *un seul échange à notre prix* pendant toute la vie du marché.
Un ordre posé au touch est laissé sur place dès que le marché bouge, et la profondeur devant nous
(72 paires en médiane) ne se consomme pas en 300 s.

🔴 **Et la marge EST le budget d'amélioration.** Pour passer devant la file il faut améliorer le
meilleur achat, ce qui coûte un cent **par jambe**. Or la marge vaut `100 − achatYES − achatNO` :
améliorer les deux jambes d'un tick consomme donc **exactement 2 cents de marge**. À 1 cent de
marge — 75 % du temps — on a le choix entre rester au fond d'une file qui ne bouge pas, ou passer
devant pour un gain **nul**. Jamais les deux. Sur 3 308 occasions, la marge après amélioration
n'a **pas une seule fois** atteint 1 cent.

⚠️ **Pire : une jambe n'a souvent aucune place pour s'améliorer.** Relevé réel —
`YES 0,34 / 0,36` et `NO 0,65 / 0,66` : on peut poser à 0,35 sur YES, mais sur NO le meilleur
achat **touche** la meilleure vente. Améliorer y croiserait le carnet, donc nous rendrait taker,
donc perdant. Le simulateur le refuse, et c'est pour ça qu'il ne pose rien.

⚠️ **Et en tête de file on subit la sélection adverse** : on est servi quand un taker informé
vend dans notre cotation, c'est-à-dire au moment où on a tort. Le simulateur ne peut pas le
voir — il suppose que notre présence ne change pas le comportement des autres. Son taux de
remplissage en tête de file est donc un **majorant**, pas une prévision.

**Conséquence pratique : ne pas armer sur `btc-updown-5m` en espérant le cent.** Le moteur est
écrit, éprouvé et branché ; ce qui manque n'est pas du code, c'est un marché où la marge dépasse
le coût d'entrée dans la file. Les pistes, par ordre de coût : les fenêtres à marge large
(≥ 3 cents, 11 % de la phase finale), les **autres familles de marchés** — le taker y est à 0,01
au lieu de 0,05, et les files y sont peut-être plus minces — et le **Maker Rebates Program**,
jamais touché sur ce compte, qui est un revenu ne dépendant pas d'être servi des deux côtés.

## Structure

```
sondes/     sondes ponctuelles en lecture seule (aucune clé, sauf mention)
src/place.ts        adresses, constantes mesurées, découverte des marchés, calcul des marges
src/carnet.ts       le carnet COMPLET par jeton + NOTRE PLACE DANS LA FILE, en deux bornes
src/reglages.ts     le contrat page <-> moteur, ses bornes, et les deux formules d économie
src/ordres.ts       LE PASSEUR : signe, poste les deux jambes en un appel, annule
src/moteur.ts       LE MOTEUR : décide, pose, suit la file, solde. Sert /flux (SSE), /etat, /sante
src/simuler-file.ts LE SIMULATEUR : paires hypothétiques, mesure du taux de remplissage réel
src/api.ts          l API publique : relaie le flux, lit/écrit les réglages, porte l interrupteur
src/etat.ts         le relevé LENT (solde, bilan de la place, portes) — requête signée + RPC
src/enregistreur.ts enregistre le flux WSS BRUT + rapport de découverte du protocole
src/analyser.ts     rejoue un enregistrement : frais réels, distribution de la marge, profondeur
src/collecteur.ts   COLLECTE CONTINUE : agrégat par minute + trames compactes gzippées, /sante
sondes/connecter.mjs    connecte le compte et dérive les identifiants CLOB (ne passe aucun ordre)
sondes/sonde-carnet.mjs tranche la sémantique de `price_change` : absolue ou delta ?
sondes/sonde-signature.mjs chiffre la signature et l annulation — SIGNE mais NE POSTE RIEN
sondes/sonde-compte.mjs        type de portefeuille, soldes, bilan réel — sans aucune clé
sondes/sonde-approbations.mjs  les approbations du CLOB, lues sur la chaîne
donnees/    enregistrements .jsonl (gitignorés)
  agregat/<jour>.jsonl       une ligne par marché et par minute. Minuscule, gardé pour toujours.
  trames/<jour>T<h>.jsonl.gz ancres `B` + deltas `C` + échanges `E`, purgés à 14 jours.
reglages/   reglages.json — le SEUL canal de la page vers le moteur (volume compose à part)
web/        la page de surveillance, tout en live (SSE) + etat.json (écrit par src/etat.ts)
```

## Le carnet, la file, et la milliseconde

**Tout ce qui suit est mesuré le 2 décembre 2026.** Les sondes sont au dépôt, rejouables.

### La sémantique du carnet (`sondes/sonde-carnet.mjs`)

🟢 **`size` d'un `price_change` est la taille TOTALE du niveau, pas un delta.** On ne l'a pas
deviné : le carnet est reconstruit **des deux façons** depuis un instantané, puis chaque
reconstruction est confrontée à l'instantané suivant. 418 confrontations, 67 270 changements →
**16 niveaux faux** en lecture absolue contre **10 754** en delta. (2ᵉ relevé : 1 994
confrontations, 95 454 changements, 134 contre 28 810. Même verdict.)

🟢 **Un instantané `book` arrive toutes les 0,2 s par jeton** (210 en 45 s), avec jusqu'à 99
niveaux. Le ré-ancrage est donc quasi continu : les deltas ne servent qu'à combler les 200 ms
entre deux instantanés — exactement l'échelle visée.

🔴 **Les deux jetons d'un même marché partagent un long préfixe** (`752138281968…` pour les deux
jambes). Tronquer un id de jeton pour l'afficher ou le comparer **confond les deux côtés**.

🔴 **L'ordre des niveaux est piégeux** : le SDK documente les `bids` en ordre **croissant** et les
`asks` en ordre **décroissant** — le meilleur niveau est le **dernier** du tableau. Mesuré :
`premier bid = 0,01, dernier = 0,65`. `src/carnet.ts` prend donc le max et le min, jamais `[0]`.

### Notre place dans la file, et pourquoi c'est un INTERVALLE

Le flux publie des tailles **agrégées** par niveau. Quand un niveau maigrit, rien ne dit si c'est
un **échange** (qui consomme par l'avant, donc nous rapproche) ou une **annulation**, dont on
ignore la position. Afficher un seul nombre serait prétendre savoir. `PlaceEnFile` tient donc
**deux bornes** — annulations supposées derrière (pessimiste) ou devant (optimiste) — et la page
affiche l'intervalle. Ce qui est **factuel**, c'est notre remplissage : il vient du canal `user`
et de `sizeMatched`, pas de cette estimation.

🟢 **Et le carnet se vérifie lui-même.** Chaque `price_change` porte `best_bid` et `best_ask` :
on les confronte à notre reconstruction. Un désaccord **désancre** le carnet, qui redevient
inexploitable jusqu'au prochain instantané — 200 ms au pire. Sans ce témoin, un carnet faux
afficherait une file fausse sans rien dire.

### Le budget de temps (`sondes/sonde-signature.mjs`, qui SIGNE mais ne poste rien)

| | |
|---|---|
| signature d'un ordre, à chaud | **2,4 ms** — locale, aucun réseau |
| aller-retour vers la place, depuis le VPS | ~32 ms (83 ms depuis le poste) |
| **trame → ordre posé, depuis le VPS** | **~35 ms** |
| `cancelMarketOrders` | 212 ms d'ici, donc ~80 ms du VPS — la défense |

🟢 **Aucun stock d'ordres à pré-signer** : signer coûte 2,4 ms, on signe à la pose.

🔴 **MAIS le coût à froid est PAR MARCHÉ, pas par processus** — 164 ms sur un marché jamais vu,
contre 2,5 ms sur la **seconde jambe du même** marché. `createLimitOrder` interroge
`clob/markets-by-token/<id>` pour le tick et le negRisk, et met en cache par marché. Les marchés
tournant toutes les 300 s, la première pose d'un marché neuf arriverait **57 fois trop tard**. Le
moteur **chauffe** donc les deux jetons dès la découverte (un ordre signé puis jeté, qui ne part
jamais). Vérifié en marche : `193 ms / 3,1 ms / 205,7 ms / 4,3 ms`.

⚠️ **J'avais d'abord conclu « coût par processus »**, en n'ayant testé que la seconde jambe du
même marché — qui partage le cache. Il a fallu un **second marché** pour voir la vérité.

## Les trois règles du passeur d'ordres

🔴 **1. `postOnly: true` sur toute jambe maker.** La marge taker est négative (−1,05 cent mesuré) :
être pris pour un taker par accident transforme un cycle gagnant en perte. Avec `postOnly`, la
place **refuse** l'ordre (`post_only_would_cross`) — rien plutôt qu'une perte. La seule exception
est la complétion volontaire d'une jambe seule, qui passe par `prendre()`, lequel le dit dans son
nom. Et si un ordre `postOnly` rendait quand même `status: matched`, le moteur **crie** : ça
voudrait dire qu'on a payé des frais takers contre notre gré.

🔴 **2. La porte d'armement est un PRÉDICAT, dans le passeur.** Pas un booléen posé ailleurs.
Raison vécue, trouvée le 2 décembre avant le premier tir : la première version ouvrait le passeur
avec `arme: true` en laissant un autre drapeau décider, et la branche « à blanc » du moteur
appelait quand même `poserPaire()` — **le mode à blanc postait de vrais ordres**. Avec un
prédicat consulté à chaque appel, la décision ne vit plus à deux endroits.

🔴 **3. L'annulation n'est PAS derrière cette porte.** Même bug, autre bout : désarmer rend le
prédicat faux *avant* l'appel, donc « éteindre » ne retirait **rien** et les cotations restaient
vivantes au carnet sans personne pour suivre leur file. La garde juste est « ce processus a-t-il
déjà posté ? ».

Et un **plafond de cadence dur** (60 ordres/min par défaut) vit dans le passeur, parce que c'est
le seul passage obligé : une boucle qui s'emballe peut poster à 35 ms l'unité.

## Le tableau de bord, en direct

Tout est poussé : le moteur publie son **état complet chaque seconde** et chaque **événement à
l'instant où il arrive**, en SSE. Seul le bloc « Compte » (solde, bilan de la place, portes) vient
du cache lent de l'API, parce qu'il coûte plusieurs secondes à relever.

🔴 **Le flux descendant est en SSE, pas en WebSocket, et c'est un choix.** Zéro dépendance (un
serveur WebSocket n'existe pas dans Node, seulement un client), aucun framing fait à la main dans
le chemin de l'argent, et ça traverse nginx et Cloudflare. L'**armement**, lui, est un `POST`
authentifié : on veut une trace auditable de « qui a armé, et quand », pas une trame anonyme.

🔴 **`EventSource` ne sait PAS envoyer `Authorization`.** Et mettre le jeton dans l'URL est exclu
(journaux nginx, journaux Cloudflare, historique du navigateur). La page lit donc le flux en
`fetch` + `ReadableStream`, avec un parseur SSE écrit dedans. **Ne pas « simplifier » vers
`EventSource` :** ça obligerait à remettre le jeton dans l'URL.

🔴 **Et nginx doit poser trois directives, sinon le direct n'est pas direct.**
`proxy_buffering off` (sinon la réponse part par blocs de quelques kilo-octets et la page semble
gelée), `proxy_read_timeout 3600s` (un flux SSE reste ouvert et peut rester muet ; les 15 s du
relais normal le couperaient toutes les 15 secondes), et `gzip off` (la compression à la volée
garde les octets en attente d'un bloc — même panne, autre porte). Tout est dans
`deploiement/nginx-ciam.conf`.

### Le réglage, et l'asymétrie de l'interrupteur

Le **fichier de réglages est le seul canal** de la page vers le moteur : l'API l'écrit
atomiquement, le moteur le relit chaque seconde. Il survit à un redémarrage, et « qui a armé, et
quand » y est lisible. L'armement coûte donc au plus une seconde.

🔴 **Échouer fermé.** Fichier absent, illisible, ou champ hors bornes ⇒ on retombe sur un défaut
qui porte `arme: false`. Et `POST /v1/armer {arme:true}` est **refusé en 409** si les réglages
n'ont jamais été enregistrés : sinon on armerait sur une taille et un seuil que personne n'a
choisis. **Désarmer, en revanche, est toujours permis** — un bouton d'arrêt ne doit jamais
dépendre de l'état d'un fichier.

Dans la page, **armer demande deux gestes** avec les réglages récapitulés entre les deux ;
**éteindre en demande un**. Un clic distrait ne doit pas suffire à engager de l'argent, et un
bouton d'arrêt difficile à presser n'est pas un bouton d'arrêt.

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
# --- observer, sans aucune clé -----------------------------------------
node sondes/sonde-ensemble-complet.mjs   # la marge YES+NO, en direct
node sondes/sonde-carnet.mjs 120         # tranche la sémantique de price_change
node src/enregistreur.ts 180             # enregistre 180 s de flux brut
node src/analyser.ts donnees/brut-*.jsonl

# --- LE CHIFFRE QUI DÉCIDE : paires hypothétiques, aucun ordre ---------
#     minutes, seuil en cents, parts/jambe, décalage en ticks
node src/simuler-file.ts 12 1 5 0        # au meilleur achat  -> 0 servie (mesuré)
node src/simuler-file.ts 12 1 5 -1       # on améliore d un tick -> 0 posable (mesuré)

# --- avec la clé. La sonde SIGNE mais ne poste RIEN. -------------------
node --env-file=.env sondes/sonde-signature.mjs

# --- le moteur, DÉSARMÉ (aucun fichier de réglages = aucun ordre) ------
node --env-file=.env src/moteur.ts       # /flux (SSE), /etat, /sante sur le 8093
node --env-file=.env src/api.ts          # relaie le flux, porte l interrupteur
```

🔴 **Le moteur démarre toujours désarmé**, et il le reste tant que `reglages.json` n'existe pas :
le repli porte `arme: false`. Pour l'armer, il faut passer par la page — ou écrire le fichier.
Pour l'éprouver **sans aucun risque**, l'armer avec `margeMiniCents: 50` : la marge mesurée vaut
1 cent (13 au maximum), donc aucune occasion ne peut qualifier. C'est ainsi que le chemin
d'armement a été vérifié le 2 décembre 2026 — `peutAgir: true`, et zéro ordre.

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

   🔴 **Mais Hostinger ne respecte pas le `no-cache` du `.htaccess` sur les `.js`** :
   `config.js` y est servi en `Cache-Control: max-age=14400` avec un `expires` à **+7 jours**,
   là où l'`index.html` obtient bien `no-cache` (mesuré le 2 décembre 2026, même `FilesMatch`).
   Et le symptôme est le pire possible : `window.CIAM` absent ou périmé fait retomber la page
   sur son défaut codé en dur (`jetonRequis: false`), donc **plus aucun formulaire de jeton**
   et un `fetch` de `etat.json` en 404 — « je ne vois pas où mettre le jeton ». Depuis **015**,
   le lien de la page porte l'empreinte du contenu (`config.js?h=…`), et l'`index.html` étant
   `no-cache` des deux côtés, une URL qui change ne peut pas sortir d'un cache. ⚠️ Pour une page
   déjà ouverte avant 015 : **Ctrl+Maj+R** une fois, sinon le vieux `config.js` tient 4 h.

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

- [x] **Simulateur de file** — `src/simuler-file.ts`, et **son verdict est négatif** : 0 paire
      servie au meilleur achat, 0 paire posable en améliorant. Voir la section « LA MESURE QUI
      CONTREDIT LA STRATÉGIE ». C'est le chiffre qui bloquait tout, et il dit non.
- [x] **Carnet complet et place dans la file** — `src/carnet.ts`, en deux bornes, avec
      auto-vérification contre le haut de carnet annoncé par le flux.
- [x] **Passeur d'ordres** — `src/ordres.ts`. `postOnly` partout, porte en prédicat, plafond de
      cadence, annulation hors porte. Signature mesurée à 2,4 ms, chauffe par marché.
- [x] **Moteur hybride** — `src/moteur.ts`. Éprouvé en marche le 2 décembre 2026 : 63 min à
      blanc, 100 881 trames, zéro ordre ; puis armement réel vérifié en 4 s avec un seuil
      inatteignable, et désarmement qui retire.
- [x] **Flux live + réglages + interrupteur** — `src/api.ts`, `/v1/flux` en SSE relayé,
      `/v1/reglages`, `/v1/armer`. Les quatre portes éprouvées (401 sans jeton, refus nommés,
      409 sans réglages, 405 hors des deux routes d'écriture).
- [x] **Front refait au registre yerbatsede**, tout en live. Le constructeur du dist passe ses
      portes (aucun secret, empreinte de `config.js` posée).

**Ce qui reste, et dans cet ordre :**

- [ ] 🔴 **Trouver un marché où la stratégie existe.** C'est le seul vrai blocage, et il n'est
      pas logiciel. `src/simuler-file.ts` accepte déjà seuil, taille et décalage : le rejouer sur
      d'autres familles (taker à 0,01 au lieu de 0,05, files peut-être plus minces) avant
      d'écrire une ligne de plus.
- [ ] **Chiffrer le Maker Rebates Program.** Jamais touché sur ce compte (`maker_rebate = 0,00`).
      C'est un revenu qui ne dépend **pas** d'être servi des deux côtés — donc il survit au
      verdict ci-dessus. Barème par palier non encore relevé.
- [ ] 🔴 **La VENTE n'est pas implémentée.** Le passeur n'achète que (`side: BUY`). Couper une
      jambe seule exige `side: SELL` : aujourd'hui le moteur journalise la coupe et **porte** la
      jambe jusqu'à la résolution, ce qui est la perte **maximale**, pas la perte coupée. À
      écrire avant tout armement réel sur un marché où l'on serait effectivement servi.
- [ ] **Re-mesurer le taux taker.** Tension non résolue : la doc annonce 0,05 sur BTC 5m, mais
      les 472 échanges du 30 novembre portaient tous `fee_rate_bps = "0"`. Le canal `user` du
      moteur lit désormais `feeRateBps` sur **nos** échanges : le premier échange réel tranchera.
- [ ] **Déployer le service `moteur`** : le `docker-compose.yml` le porte (volume `./reglages`
      séparé, car `./donnees` est monté en lecture seule pour l'API), mais
      `.github/workflows/collecteur.yml` ne le démarre pas encore — il nomme `collecteur api`.
      ⚠️ Le compose et le vhost n'ont pas pu être validés depuis le poste : `docker` n'y est pas.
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
