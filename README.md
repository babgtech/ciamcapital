# CIAM Capital — Polymarket

Moteur d'**ensembles complets** sur Polymarket : acheter YES **et** NO en maker, pour une
somme inférieure à 1,00 $. Un ensemble complet (1 YES + 1 NO) paie 1,00 $ à la résolution
quoi qu'il arrive — **aucun risque directionnel**.

Node ≥ 24 : `WebSocket` et l'exécution directe des `.ts` sont natifs. **Aucune dépendance.**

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
donnees/    enregistrements .jsonl (gitignorés : ~15 Go/jour)
```

Méthode suivie : **enregistrer brut, puis découvrir**. Un parseur écrit contre une doc supposée
mentirait en silence ; `src/analyser.ts` est écrit contre des trames réelles.

## Commandes

```bash
node sondes/sonde-ensemble-complet.mjs   # la marge YES+NO, en direct
node src/enregistreur.ts 180             # enregistre 180 s de flux
node src/analyser.ts donnees/brut-*.jsonl
```

## Déploiement (prévu)

Sur le **VPS Hostinger de BOLO** (`187.124.169.251`) : conteneur dans le même
`docker compose`, front de surveillance poussé par `rsync` vers `/var/www/`, CI par le runner
self-hosted. Tout le montage est décrit dans `C:\bolo\CLAUDE.md` §6.

⚠️ Ce VPS porte la production de BOLO. La clé privée du bot y sera de l'argent liquide sur la
même machine, et Browserless y consomme du CPU — ce qui se paie en latence. Choix assumé.

## Ce qu'il reste

- [ ] **Simulateur de file** : rejouer les trames en suivant la position d'un ordre hypothétique
      dans la file, pour mesurer la probabilité d'être servi — et surtout celle de rester à une
      seule jambe. Rien n'avance avant ce chiffre.
- [ ] Règle de sortie de jambe seule, avec échéance dure avant l'expiration.
- [ ] Front de surveillance (Hostinger).
- [ ] Signature des ordres (EIP-712 + dérivation des identifiants L2). **Exige une clé privée
      dédiée** et l'adresse du proxy wallet ; rien de tout cela n'est requis avant.
