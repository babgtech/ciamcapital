# PROMPT AGENT — Refonte du bot de market making Siam Capitals (Polymarket CLOB)

## 0. Contexte et constat

Tu travailles sur le bot de market making de Siam Capitals sur Polymarket. La version actuelle a fait perdre de l'argent parce qu'elle **n'applique pas les paramètres du panel** :
- Taille par position de 5 $ configurée, mais près de 10 $ engagés sur une position.
- 4 positions ouvertes en même temps sur le même côté, soit environ 20 $ d'exposition, et c'était le côté perdant.
- Ordre de sortie (revente ou jambe opposée) non posé, ou posé en retard.
- Pas de recotation quand l'ordre est dépassé.
- Coupe dure (sortie forcée après X secondes) non exécutée.

C'est un bot de **fourniture de liquidité**, pas un bot de pari. Objectif : capturer le spread configuré (1 centime par défaut), avec une exposition minimale et limitée dans le temps. **Chaque paramètre du panel est une contrainte dure, jamais une suggestion.** En cas de doute, le bot ne trade pas.

Corrige le bot selon la spécification ci-dessous. Ne garde rien de l'ancienne logique d'ordres qui contredit ce document.

---

## 1. Principes non négociables

1. **Maker par défaut.** Tout ordre d'entrée, de revente ou de recotation est un ordre limite `post_only=true` (GTC ou GTD). Un ordre qui croiserait le carnet doit être **rejeté**, jamais exécuté en taker.
2. **Une seule exception taker : la coupe dure** (section 5.4), après expiration du chrono d'exposition, ou par le kill switch.
3. **Une seule source de vérité pour les positions : les exécutions confirmées** (canal WebSocket `user` + réconciliation REST). Ne jamais déduire une position d'un ordre envoyé.
4. **Les limites de risque sont vérifiées AVANT chaque envoi d'ordre**, dans une seule fonction `risk_check()`. Si elle refuse, l'ordre n'est pas envoyé et l'événement est journalisé.
5. **Un seul cycle actif par marché.** Jamais deux entrées simultanées sur le même marché (c'est le bug des 4 positions).
6. **Annuler avant de remplacer.** Une recotation = annulation confirmée de l'ancien ordre, puis envoi du nouveau. Utiliser le `replace` atomique s'il existe, sinon annulation, attente d'acquittement, puis envoi. Il ne doit jamais y avoir deux ordres d'entrée vivants pour le même cycle.
7. **Idempotence.** Chaque ordre porte un `client_cycle_id` + un numéro de séquence. Un message rejoué ou une reconnexion ne doit jamais dupliquer un ordre.
8. **Arrondis.** Les prix respectent le `tick_size` du marché, lu dans l'API, jamais codé en dur. Les tailles respectent le `min_order_size`. La taille en parts se calcule ainsi : `floor(montant_cycle / prix_entrée)`, arrondi vers le bas. Le montant engagé ne dépasse **jamais** `montant_par_cycle`.

---

## 2. Paramètres du panel (contrat)

Tous ces paramètres sont lus depuis le panel au démarrage de chaque cycle, validés (types, bornes), et figés pour la durée du cycle. Une modification en cours de cycle s'applique au cycle suivant.

| Paramètre | Type | Rôle |
|---|---|---|
| `mode` | enum `ALLER_RETOUR` / `ENSEMBLE_COMPLET` / `SEUIL_TENDANCE` | Stratégie (section 4) |
| `montant_par_cycle` | USD | Montant maximal engagé par cycle, plafond dur |
| `spread_vise` | centimes | Écart entre prix d'entrée et prix de sortie (1 par défaut) |
| `tick_recotation` | ticks | Pas de déplacement lors d'une recotation |
| `delai_min_recotation` | ms | Délai minimum entre deux recotations du même ordre |
| `coupe_dure` | secondes | Exposition maximale après la première exécution, avant la sortie forcée |
| `seuil_marge` | centimes | Marge minimale nette (frais inclus) pour entrer ; sinon pas d'entrée |
| `decalage_pause` | secondes | Pause après un cycle perdant avant de réessayer sur le même marché |
| `taille_jambe` | parts | Taille de chaque jambe ; plafonnée par `montant_par_cycle` |
| `prix_seuil` | prix (0–1) | Déclencheur du mode SEUIL_TENDANCE : **prix taker (meilleur ask)** ; l'entrée maker se fait un tick en dessous |
| `prix_max_poursuite` | prix (0–1) | Prix taker au-delà duquel on ne recote plus l'entrée |
| `recotations_max` | int | Nombre maximal de recotations d'entrée par cycle |
| `fenetre_tendance` | N trades | Nombre de derniers trades pour détecter la tendance |
| `exposition_max_globale` | USD | Exposition totale ouverte, tous marchés confondus |
| `perte_max_marche` | USD | Perte max par marché, après quoi le marché est abandonné |
| `perte_max_jour` | USD | Perte max journalière, après quoi tout s'arrête (kill switch) |
| `cycles_perdants_max_marche` | int | Nombre de cycles perdants après lequel le marché est abandonné |
| `arret_avant_fin` | secondes | Pas de nouvelle entrée à moins de X s de la clôture ou de la résolution du marché |
| `dry_run` | bool | Simulation : aucun ordre réel, mais toute la logique et le journal tournent |

---

## 3. Machine à états d'un cycle (obligatoire)

Implémente chaque cycle comme une machine à états explicite, avec un journal de chaque transition (horodatage en ms, état avant/après, raison).

```
IDLE
  └─(conditions d'entrée OK + risk_check OK)→ QUOTING_ENTRY
QUOTING_ENTRY      ordre(s) d'entrée vivant(s), recotation selon les règles
  ├─(aucune exécution, conditions plus valides)→ CANCEL → IDLE
  └─(première exécution, même partielle)→ EXPOSED   ← le chrono coupe_dure démarre ICI
EXPOSED            ordre(s) de sortie posé(s) IMMÉDIATEMENT sur la quantité exécutée
  ├─(sortie entièrement exécutée avant coupe_dure)→ CLOSED_PROFIT
  ├─(coupe_dure expirée)→ FORCED_EXIT
  └─(nouvelle exécution partielle de l'entrée)→ ajuster la taille de la sortie (reste EXPOSED)
FORCED_EXIT        annuler tous les ordres du cycle, puis solder le reliquat en taker (FAK/FOK)
  └→ CLOSED_LOSS (ou CLOSED_FLAT)
CLOSED_PROFIT      → marché marqué « fait », plus aucune entrée sur ce marché → marché suivant
CLOSED_LOSS        → décalage_pause, puis IDLE si les limites le permettent, sinon abandon du marché
```

Règles clés :
- **Le chrono démarre à la première exécution**, partielle ou totale, de n'importe quelle jambe d'entrée. Il ne redémarre pas sur les exécutions suivantes.
- **La sortie est posée dans le même tick de traitement que la réception de l'exécution** (cible < 50 ms), sur la quantité **réellement** exécutée. Si l'entrée se complète par morceaux, la sortie est augmentée en conséquence.
- **À l'entrée dans EXPOSED, l'ordre d'entrée restant est annulé** (pas de deuxième entrée pendant l'exposition), sauf en mode ENSEMBLE_COMPLET où la jambe opposée reste vivante (section 4.2).
- **Un marché profitable est verrouillé** : après CLOSED_PROFIT, plus aucune entrée sur ce marché.

---

## 4. Les trois modes

### 4.1 ALLER_RETOUR (achat puis revente du même token)
1. Entrée : achat limite `post_only` du token à `best_ask − tick_size`, c'est-à-dire un tick sous le prix taker (même convention qu'en 4.3), sans jamais croiser.
2. À l'exécution : vente limite `post_only` immédiate du même token à `prix_entrée + spread_vise`, pour la quantité exécutée.
3. Recotation de la vente : seulement vers le haut si le marché monte, **jamais en dessous de `prix_entrée + spread_vise`** avant expiration de la coupe dure.
4. À l'expiration de la coupe dure : annulation, puis vente du reliquat en taker.

### 4.2 ENSEMBLE_COMPLET (OUI + NON pour moins de 1 $)
1. Pose **simultanée** de deux achats limites `post_only` : OUI à `p_oui` et NON à `p_non`, avec `p_oui + p_non <= 1 - spread_vise` (et `<= 1 - seuil_marge`).
2. Si les deux sont exécutés : appel à **merge** (CTF `mergePositions`, via le relayer) sur la quantité appariée, puis CLOSED_PROFIT.
3. Si une seule jambe est exécutée : le chrono démarre. La jambe manquante est recotée vers le haut, **sans jamais dépasser `1 - p_jambe_exécutée - seuil_marge`**.
4. À l'expiration de la coupe dure : annulation de la jambe manquante, puis vente en taker de la jambe exécutée non appariée.
5. En cas d'exécutions partielles inégales : merge de la partie appariée, et la partie non appariée suit l'étape 4.

### 4.3 SEUIL_TENDANCE (déclenchement par seuil + direction) — logique HFT

**Convention de prix, à respecter strictement :**
- `prix_seuil` est le **prix taker**, c'est-à-dire le **meilleur ask** du token, le prix que voit et paie un utilisateur qui achète immédiatement.
- Notre entrée est **toujours maker, un tick sous ce prix taker** : `prix_entrée = best_ask − tick_size`. Exemple : prix taker à 0,60, donc nous achetons en limite `post_only` à 0,59. Le seuil n'est **pas** « le prix descend à 0,59 ».
- Notre sortie est **toujours maker** : `prix_sortie = prix_entrée + spread_vise`. Exemple : `spread_vise` = 1 centime, achat à 0,59, revente à 0,60 ; `spread_vise` = 2 centimes, revente à 0,61.
- Un prix d'entrée ou de sortie qui croiserait le carnet est refusé (`post_only`), jamais converti en taker.

**Déroulé :**
1. **Détection de la tendance** en temps réel sur le WebSocket `market` : haussière si au moins `k` des `fenetre_tendance` derniers trades sont des achats agressifs **et** si le meilleur ask monte ; baissière dans le cas symétrique ; neutre sinon. Chaque décision est journalisée.
2. **Déclenchement** : quand le **meilleur ask** du token atteint `prix_seuil` dans la direction de la tendance, le cycle démarre :
   - tendance haussière : on travaille le token qui monte ;
   - tendance baissière : on travaille le token qui monte par symétrie, c'est-à-dire le côté opposé (si OUI baisse, NON monte), avec la même convention.
3. **Entrée immédiate** (même tick de traitement) : achat limite `post_only` à `best_ask − tick_size`, taille = `min(taille_jambe, floor(montant_par_cycle / prix_entrée))`.
4. **À la première exécution** (même partielle) : vente limite `post_only` immédiate à `prix_entrée + spread_vise` sur la quantité exécutée. Le chrono `coupe_dure` démarre. Cible : < 50 ms entre la réception de l'exécution et l'envoi de la vente.
5. **Recotation de l'entrée (on suit le prix taker)** : tant que l'achat n'est pas exécuté et que la tendance tient, le bot maintient l'achat à `best_ask − tick_size`. Si le meilleur ask passe de 0,60 à 0,61, l'achat est déplacé de 0,59 à 0,60 (annulation puis repose), au plus une fois toutes les `delai_min_recotation` ms. Garde-fous obligatoires :
   - plafond `prix_max_poursuite` (panel) au-delà duquel on ne poursuit plus ;
   - arrêt de la poursuite si la tendance repasse à neutre ou s'inverse ;
   - `recotations_max` par cycle.
6. **Recotation de la sortie** : la vente reste à `prix_entrée + spread_vise`. Elle peut être relevée si le marché monte, mais **jamais abaissée sous `prix_entrée + spread_vise`** avant l'expiration de la coupe dure.
7. **Fin de cycle** :
   - sortie entièrement exécutée avant la coupe dure : CLOSED_PROFIT, marché verrouillé, passage au marché suivant ;
   - coupe dure expirée : annulation, vente du reliquat en taker, CLOSED_LOSS, `decalage_pause`, puis nouvelle tentative si les limites le permettent.

---

## 5. Gestion du risque (dans `risk_check()`)

1. **Avant chaque ordre d'entrée** : `exposition_ouverte_globale + montant_ordre <= exposition_max_globale`, `montant_ordre <= montant_par_cycle`, aucun cycle actif sur ce marché, marché non verrouillé, `perte_jour < perte_max_jour`, `perte_marché < perte_max_marche`, et `temps_restant_marché > arret_avant_fin`.
2. **Marge nette** : n'entrer que si `spread_vise - frais_estimés_pire_cas >= seuil_marge`. Le pire cas inclut le coût d'une sortie taker : lire `feeRate` / `fee_schedule` du marché via l'API, avec la formule `fee = C × feeRate × p × (1 − p)`. Ne jamais coder les frais en dur.
3. **Positions inattendues** : si la réconciliation trouve une position non rattachée à un cycle, le bot passe en FORCED_EXIT sur cette position et lève une alerte.
4. **Kill switch** : bouton dans le panel + déclenchement automatique (perte journalière, déconnexion WebSocket > N s, erreurs d'API en rafale). Effet : annulation de tous les ordres (`cancel_all`), arrêt des entrées, puis sortie des positions selon la politique choisie.
5. **Cancel-on-disconnect** : si le WebSocket `user` tombe, annuler tous les ordres via REST immédiatement, réconcilier, et ne reprendre qu'après la resynchronisation.

---

## 6. Données temps réel et exécution

- **WebSocket `market`** : carnet (meilleur bid/ask + profondeur) et trades, pour la tendance et la recotation.
- **WebSocket `user`** : exécutions, statuts d'ordre. C'est le seul déclencheur des transitions QUOTING_ENTRY → EXPOSED → CLOSED.
- **Réconciliation REST** toutes les N secondes et après chaque reconnexion : ordres ouverts + positions ; tout écart est journalisé et corrigé.
- Heartbeats, reconnexion avec backoff, resynchronisation complète du carnet après reconnexion.
- Latence mesurée et journalisée : réception d'une exécution → envoi de la sortie. Cible < 50 ms en local, alerte au-delà de 300 ms.
- Respect des limites de requêtes de l'API (file d'envoi avec priorités : annulations et sorties d'abord, entrées ensuite).

---

## 7. Journal et métriques (affichés dans le panel)

Par cycle : marché, mode, prix et tailles d'entrée et de sortie, horodatages, durée d'exposition, motif de clôture (PROFIT / COUPE_DURE / KILL / ABANDON), PnL brut, frais, PnL net.

Agrégats par jour et par mode :
- taux de cycles complets (sortie exécutée avant la coupe dure) ;
- gain moyen par cycle complet ; perte moyenne par sortie forcée ;
- **espérance par cycle** = taux_complet × gain_moyen − taux_forcé × perte_moyenne ;
- PnL net cumulé, exposition max atteinte, latence p50/p95.

---

## 8. Tests obligatoires avant tout argent réel

1. **Tests unitaires** de la machine à états : chaque transition, exécutions partielles, double exécution, reconnexion pendant EXPOSED, coupe dure qui expire pendant une recotation, annulation refusée.
2. **Tests de non-régression sur les bugs constatés** :
   - le montant engagé ne dépasse jamais `montant_par_cycle` (le test doit échouer si on reproduit le cas 5 $ → 10 $) ;
   - impossible d'ouvrir un deuxième cycle sur un marché qui en a déjà un (cas des 4 positions) ;
   - la sortie est posée après chaque exécution d'entrée ;
   - la coupe dure s'exécute exactement à `t_première_exécution + coupe_dure`.
3. **Rejeu** sur des données de marché enregistrées (carnet + trades) pour estimer l'espérance par mode.
4. **`dry_run=true` pendant au moins 48 h en conditions réelles**, avec journal complet, avant d'activer le trading réel.
5. Puis trading réel à **1 $ par cycle**, `exposition_max_globale` à 5 $, pendant au moins 3 jours. Augmentation uniquement si l'espérance mesurée est positive.

---

## 9. Livrables

- Code corrigé + tests qui passent en CI. Le pipeline CI/CD bloque le déploiement si un test échoue.
- Un `CHANGELOG` qui liste chaque bug corrigé et sa cause racine (pourquoi 10 $ au lieu de 5 $, pourquoi 4 positions, pourquoi pas de revente).
- Le panel affiche l'état de la machine pour chaque marché actif, les ordres vivants, le chrono de coupe dure en cours, et les métriques de la section 7.
- Aucun paramètre en dur dans le code : tout vient du panel ou de l'API du marché.

**Critère d'acceptation : en dry run, sur 48 h, zéro dépassement de taille, zéro cycle en double, 100 % des exécutions d'entrée suivies d'une sortie en moins de 300 ms, 100 % des coupes dures exécutées à l'heure.**
