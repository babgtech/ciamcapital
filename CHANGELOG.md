# Journal des corrections — bot de market making

Un bug par section, avec **sa cause racine** et **la mesure** qui la prouve. Pas
de « correction de robustesse » : si on ne sait pas pourquoi c'est arrivé, ce
n'est pas corrigé.

---

## 2026-12-02 — « 5 $ au panel, près de 20 engagés, 4 positions, aucune revente »

Constat de Raoul, sur un tir réel : montant par cycle réglé à 5 $, exposition
réelle proche de 20 $ sur 4 positions du même côté, ordre de sortie non posé,
pas de re-cotation, et coupe dure de 8 s non exécutée.

### 1. Le montant engagé dépassait le montant par cycle

**Trois causes, pas une.** Chacune suffisait.

**1a. Le plafond n'était pas en dollars.** Le seul plafond global était
`plafondPartsEnVol`, en **parts** : 100 parts. À p = 0,50 cela autorise **50 $**.
Le réglage « montant par cycle » n'était donc borné que *par cycle*, jamais au
total. Mesuré sur le moteur réel, 4 marchés suivis, montant 5 $ :

| plafonds | cycles ouverts | engagé |
|---|---|---|
| `cyclesMax: 4`, `expositionMaxUsdc: 20` (ce que le code faisait) | 4 | **19,60 $** |
| `cyclesMax: 1`, `expositionMaxUsdc: 5` (corrigé) | 1 | **4,90 $** |

**1b. Rien ne bornait le nombre de cycles.** La boucle de décision fait
`for (const m of marchesSuivis) tenterTour(m)` : un cycle par marché suivi,
chacun au montant plein. 4 marchés = 4 × le montant.

**1c. Le re-cotage grossissait le montant en silence.** `recoterSiBesoin`
reposait `x.parts` — la taille calculée au **premier** prix — à un prix neuf, et
un re-cotage suit le contact *vers le haut* : 10 parts décidées à 0,50 (5,00 $)
reposées à 0,60 engagent 6,00 $. Aucune porte ne le voyait, puisque la taille en
parts n'avait pas changé.

**Correction** — `src/risque.ts`, neuf : une porte **pure** `porteRisque()`, seul
endroit du dépôt autorisé à dire oui à de l'argent neuf. Elle connaît le montant
réel de l'ordre (`parts × prix`), l'argent déjà engagé, les cycles vivants, les
pertes du jour et du marché. Nouveaux réglages : `expositionMaxUsdc`,
`cyclesMax`, `recotationsMax`, `decalagePauseS`, `plafondPerteMarcheUsdc`,
`cyclesPerdantsMaxMarche`. Le re-cotage recalcule ses parts au prix neuf et
repasse par la porte.

### 2. Deux ordres pouvaient partir sur le même marché

**Cause racine :** `setInterval(tour, 250)` ne sérialise pas. Une ouverture dure
35 à 85 ms entre sa porte `tours.has()` et son `tours.set()` final — signature
plus aller-retour vers la place. Deux passes de la boucle franchissaient donc la
**même** porte.

**Correction :** `ouvertures`, un verrou par marché posé *synchroniquement* avant
tout `await`, dans un `try/finally` ; et `tourEnCours`, qui interdit à la boucle
de se chevaucher avec elle-même.

### 3. La sortie n'était pas posée, ou pas reposée

**Cause racine — et c'est la plus coûteuse.** Le passeur rend `ordreId` sur
chaque pose **depuis toujours**, et le moteur ne s'en servait pas : il
reconnaissait ses remplissages par `(jeton, prix arrondi au cent)`. Après un
re-cotage, `centsAchat` a changé ; l'ancien ordre pouvait encore être servi —
l'annulation coûte ~80 ms et peut échouer — et son remplissage arrivait au
**vieux prix**, n'était attribué à aucun cycle, donc : `achetees` restait à 0,
aucune vente posée, aucune coupe armée. **On détenait des parts dont le moteur ne
savait rien.**

Second défaut : la vente partait **une fois**, sur la trame du remplissage. Si
elle était refusée (cadence, `post_only_would_cross`, exception réseau), rien ne
la reposait.

**Correction :** attribution **par identifiant d'ordre**, le prix ne servant plus
que de repli — et ce repli est journalisé. Les ordres abandonnés par un re-cotage
restent sous surveillance (`idsAbandonnes`). Les remplissages sont cumulés **par
ordre**. Un remplissage que personne ne réclame sur un jeton suivi déclenche une
alerte nommée. Et la sortie manquante est reposée **à chaque passage** de la
boucle (`surRemplissageAchat` est idempotente : elle ne couvre que
`achetees − couvertes`).

### 4. La coupe dure n'arrivait pas à l'heure

**Cause racine :** la coupe était une condition *dans* la boucle de décision, et
cette boucle `await` une réconciliation signée puis, par cycle, un re-cotage
(annulation + deux signatures + pose). La coupe partait quand la boucle y
arrivait — et pas du tout si un de ces allers-retours restait pendu.

**Mesure** (`sondes/epreuve-coupe-a-l-heure.mjs`, les deux conceptions côte à
côte, boucle chargée de 3 × 400 ms) :

| conception | retard moyen | pire cas |
|---|---|---|
| condition dans la boucle | 104 ms | 160 ms |
| minuteur dédié | 8 ms | 20 ms |

⚠️ **Honnêteté sur ce chiffre :** 160 ms de retard n'expliquent pas une position
gardée ouverte plusieurs minutes. Le retard de boucle était un *second* défaut ;
la cause de « il garde la position » est le point 3 — un remplissage non attribué
n'arme aucune coupe du tout.

**Correction :** `armerCoupe()` pose un `setTimeout` à l'instant de la première
part servie, et ne le ré-arme jamais (le chrono démarre à la première exécution,
pas à la dernière). `couper()` **mesure son propre retard** (`retardMs`) et alerte
au-delà de 300 ms. La boucle garde la condition comme filet.

### 5. « Il ne re-cotait pas » — un refus muet

**Cause racine :** sur un carnet à 1 cent d'écart — le cas courant — un spread
visé de 2 cents rend `venteCible > ask` **toujours** vrai, donc aucun re-cotage,
jamais, et **sans une ligne de journal** pour le dire.

**Correction :** tout refus de la porte comme du re-cotage est nommé et publié
(`direRefus`, au plus une fois par cause et par marché toutes les 10 s). Le bloc
`risque` de `/etat` publie l'exposition en dollars, les cycles, les marchés
verrouillés, les pertes par marché et les pauses en cours.

### Ce qu'un cycle laisse derrière lui — n'existait pas

Un marché où l'on a bouclé en gain est **verrouillé** (on passe au suivant, on ne
rejoue pas un carnet où l'on vient de gagner). Un cycle perdant pose une pause
`decalagePauseS` sur ce marché, incrémente ses compteurs, et au-delà de
`cyclesPerdantsMaxMarche` ou `plafondPerteMarcheUsdc` le marché est abandonné pour
la journée.

### Portes ajoutées

- `sondes/epreuve-risque.mjs` — 24 assertions, rejoue les trois bugs ci-dessus sur
  la fonction qui décide d'engager de l'argent. **Vérifiée en l'injectant** : la
  porte d'exposition retirée, le banc passe au rouge sur 2 assertions.
  Branchée dans la CI **avant** la construction de l'image.
- `sondes/epreuve-coupe-a-l-heure.mjs` — mesure les deux conceptions du minuteur.
- `valider()` refuse désormais les plafonds **incohérents entre eux** :
  `cyclesMax × montantUsdc` au-delà de `expositionMaxUsdc` est rejeté avec la
  valeur à poser. Un panel qui promet 4 cycles quand 2 peuvent s'ouvrir mentait.

---

## 2026-12-02 (suite) — le mode `SEUIL_TENDANCE` (§4.3)

Le même cycle que l'aller-retour — même `Tour`, même vente immédiate, même coupe
dure, même porte de risque — avec un autre **déclencheur d'entrée**. Une seconde
machine à états aurait voulu dire deux endroits où oublier d'armer une coupe.

**La convention de prix, respectée à la lettre.** `prixSeuilCents` est un **prix
taker** : le meilleur ask, celui qu'on lit sur la page de Polymarket. Le
déclenchement est `meilleurAsk >= seuil` sur un côté dont la tendance est
haussière ; l'entrée est maker à **`best_ask − 1`**, et la sortie à
`entrée + spread`. Sur un carnet à 1 cent d'écart les deux conventions
coïncident ; dès que l'écart s'ouvre, `best_ask − 1` nous met **en tête** de la
file des acheteurs — ce qui est le seul moyen d'y remonter (mesure du 02/12).

### Ce qui a été mesuré avant d'écrire une ligne

**1. `side` d'un `last_trade_price` est la côte du TAKER.** Sans cette mesure, la
détection pouvait être **inversée** — un bot qui achète quand le marché vend. Vérifié
en confrontant chaque échange au haut de carnet connu juste avant, sur 472
échanges réels :

| | au ask | au bid |
|---|---|---|
| `BUY` | **302** | 9 |
| `SELL` | 2 | **75** |

97 % dans les deux sens. `BUY` = quelqu'un a payé le ask = pression haussière.
C'est une **porte** du banc, pas une note : `sondes/epreuve-tendance.mjs` rejoue
le fichier et échoue si ce rapport s'inverse.

**2. Le flux est déséquilibré : 388 achats agressifs contre 84 ventes** sur la
même période, soit 82 % d'achats en marché *ordinaire*. Un seuil de tendance à
« plus de 50 % » serait donc atteint presque tout le temps et ne dirait rien.
D'où `tendanceMiniPct` (défaut 85 %) **et** la seconde condition : le meilleur
ask doit avoir bougé. Une pression sans mouvement de prix n'est pas une tendance.

**3. Le déclencheur mord-il vraiment ?** Un mode qui n'entre jamais et un mode
cassé donnent le même journal : vide. Mesuré sur le moteur réel, 4 marchés, 4
minutes : fenêtre remplie à 5/5, **zéro entrée** — parce que le meilleur ask
restait scotché à 0,50/0,51, donc aucune dérive, donc NEUTRE. Correct, mais ça ne
prouve rien. D'où le rejeu (§8.3) : `npm run rejouer:seuil` sur les trames
enregistrées, réglages par défaut (seuil 55c, fenêtre 20, pression 85 %) :

```
echanges lus       472     instants HAUSSIERS  207
fenetres pleines   428     DECLENCHEMENTS        5
20:15:09 taker 0.65 => achat 0.64 — 95 % d achats sur 20 echanges, ask +13 cents
```

Soit un déclenchement toutes les ~2 minutes de trames. Le mode peut vivre.

**4. L'activité est très concentrée.** Sur 4 jetons suivis, deux portent 466 des
472 échanges, sur ~70 secondes : **1 échange toutes les 0,3 s** quand un jeton
est actif, et rien du tout sinon. Une fenêtre de 20 se remplit donc en 6
secondes en phase active, et jamais en marché calme. C'est voulu, mais ça veut
dire que ce mode ne travaille que par rafales.

### Le choix du côté : Up ou Down

La tendance est mesurée **séparément pour chacun des deux jetons**, sur le même
flux, chacun avec sa propre fenêtre d'échanges et son propre historique d'ask. Le
moteur ne retient que les côtés **haussiers**, donc le côté qui monte se présente
de lui-même — la symétrie du §4.3.2 (« si OUI baisse, NON monte ») est gratuite,
et il n'y a aucune règle de symétrie posée à la main qui pourrait s'inverser un
jour en silence.

**Mesure 1 — les deux jambes reçoivent bien des échanges**, donc le choix est
réellement possible. Sur le marché actif des trames enregistrées : 235 échanges
sur une jambe, 231 sur l'autre, soit 50/50. Si toute l'activité s'était
concentrée sur un seul jeton, le côté qui monte aurait été invisible et il aurait
fallu le déduire de son opposé.

**Mesure 2 — l'ambiguïté est marginale : 9,2 %.** Sur un marché binaire
(`p_up + p_down ≈ 1`) les deux côtés ne peuvent pas monter durablement ensemble ;
quand ça arrive, la fenêtre ne discrimine pas et le choix du côté se ferait sur du
bruit. Compté en rejeu : 19 instants sur 207 instants haussiers. Le moteur prend
alors le plus franc **et le dit au journal**, en nommant le réglage à corriger
(`tendanceMiniPct` ou `fenetreTendance`). C'est devenu une porte du rejeu, qui
échoue au-delà de 25 %.

**Et le moteur nomme désormais les côtés comme la place les nomme.** Il appelait
`clobTokenIds[0]` « YES » et `[1]` « NO » en dur, sur la foi d'un commentaire —
sans jamais lire le champ `outcomes` de l'API, qui vaut `["Up","Down"]` (vérifié
sur trois marchés à venir). La décision n'en dépendait pas — on travaille le jeton
qui monte, quel que soit son nom — mais la **lecture** si : si la place inversait
l'ordre, le bot aurait travaillé Down en écrivant « YES », et un pilote qui lit le
mauvais côté désarme au mauvais moment. `place.ts` lit maintenant `outcomes`, et
prévient au journal s'il est absent au lieu de supposer en silence. Les messages
du mode `ENSEMBLES` suivent la même langue : deux vocabulaires dans un même
journal se lisent comme deux marchés.

### Les garde-fous du §4.3.5, tous les trois

`prixMaxPoursuiteCents` (on ne poursuit pas un marché qui s'envole : le prix
d'achat monte, le gain reste le spread), `recotationsMax`, et l'arrêt dès que la
tendance n'est plus haussière. Chaque refus est nommé au journal
(`poursuite_plafonnee`, `tendance_perdue`).

⚠️ **Une porte de l'aller-retour est volontairement levée dans ce mode** : une
vente posée au-dessus du meilleur ask. En aller-retour on refuse (elle attend là
où personne ne vient) ; ici c'est le propos même du mode — on parie que le prix
monte. Le moteur le **dit** au journal à l'ouverture, avec le nombre de cents
au-dessus du taker.

`valider()` refuse `prixMaxPoursuiteCents < prixSeuilCents` (le cycle serait
hors plafond dès sa première seconde) et un couple seuil/spread qui sortirait de
la grille 1–99.

### Reste à faire (cahier des charges `PROMPT_BOT_MM_SIAM.md`)
- `ENSEMBLE_COMPLET` : le `merge` CTF (§4.2.2) n'est pas branché.
- `seuil_marge` en net de frais pire cas, lu depuis `feeRate` de l'API (§5.2) :
  les frais sont encore le modèle `0,05 × p × (1 − p)` mesuré, pas lus par marché.
- Cancel-on-disconnect (§5.5) : la réconciliation existe, l'annulation
  automatique à la perte du canal `user` non.
- Les agrégats d'espérance par cycle et par mode (§7).
- Les 48 h de `dry_run` (§8.4) : **pas commencées**. Le moteur ne doit pas être
  armé avant.
