# Trustpilot Scout

Petit site qui liste les entreprises référencées sur Trustpilot selon des
critères (mot-clé, secteur, note minimale, nombre d'avis, localisation) et
fouille leurs avis.
Pagination intégrée, cache et déduplication des requêtes.

Un seul formulaire, dont tous les champs se combinent :

- **Entreprise** — nom, mot-clé, domaine ou URL ;
- **Secteur** — une catégorie Trustpilot (noms français), jusqu’à la
  spécialité (« Horlogerie », « Magasin de téléphonie mobile »…), trouvée en tapant ;
- **Mots-clés dans les avis** — l’un ou l’autre des mots, dans le texte des avis ;
- **Phrase exacte dans les avis** — ces mots, dans cet ordre ;
- filtres : pays ou continent, ville, note de l’entreprise, nombre d’avis, profil
  revendiqué, réponses aux avis, note de l’avis, langue des avis, tri.

« Profil revendiqué : non » et « Répond aux avis » lisent la fiche de chaque
entreprise, comme une fouille des avis : compter quelques secondes. Une
entreprise répond aux avis si Trustpilot lui compte des réponses aux avis
négatifs, ou si un avis lu porte sa réponse.

Le type de résultat se déduit de la combinaison :

| Saisie | Résultat |
| --- | --- |
| un domaine ou une URL | les avis de cette entreprise, filtrés (texte, note, langue, tri) |
| un filtre d’avis (mots, phrase, note de l’avis, langue) | les entreprises de la source dont au moins un avis correspond, avec extraits |
| sinon | la liste des entreprises de la source |

La source est le secteur s’il est choisi (le nom saisi filtre alors ce
secteur), sinon la recherche par mot-clé (ou, à défaut, le texte des avis).
Exemple : secteur Banque & argent, France, 500 avis et +, avis 1 étoile
contenant « frais ». Une carte d’entreprise ouvre ses avis avec les mêmes
filtres ; le retour arrière revient à la liste.

## Lancer

Double-clique sur `start.cmd`, ou :

```
npm install
npm start
```

Puis ouvre http://127.0.0.1:8787

Tests (sans réseau ni navigateur) : `npm test`.

Avec Docker (Chromium inclus) :

```
docker build -t trustpilot-scout .
docker run -p 8787:8787 trustpilot-scout
```

Version en ligne : https://trustpilot.feitanx.com

Variables utiles :

| Variable | Défaut | Rôle |
| --- | --- | --- |
| `PORT` | `8787` | Port d'écoute |
| `HOST` | `127.0.0.1` | Interface d'écoute |
| `TP_BROWSER_PATH` | auto | Chemin vers `msedge.exe` / `chrome.exe` |
| `TP_CACHE_TTL_MS` | `3600000` | Durée de vie du cache des listes (1 h) |
| `TP_CONCURRENCY` | `3` | Requêtes simultanées vers Trustpilot |
| `TP_PACE_PER_MIN` | `50` | Requêtes par minute vers Trustpilot, pour tout le serveur, après une rafale (`0` : sans cadence) |
| `TP_PACE_BURST` | `30` | Requêtes envoyées d'un coup avant que la cadence s'applique |
| `TP_SCAN_MAX_PAGES` | `100` | Pages d'entreprises explorées max par recherche d'avis |
| `TP_SCAN_MAX_HITS` | `600` | Résultats max d'une collecte (fouille ou filtre du serveur) |
| `TP_SCAN_BUDGET_MS` | `20000` | Budget temps d'un scan d'avis |
| `TP_LIST_MAX_HITS` | `50000` | Résultats max d'une liste lue à la demande (au-delà des 10 000 de Trustpilot, continent) |
| `TP_COLLECTED_MAX_HITS` | `200000` | Résultats gardés en mémoire par toutes les collectes ; au-delà, les plus anciennes inactives sont oubliées |
| `TP_RATE_LIMIT_PER_MIN` | `120` | Requêtes `/api/find` par minute et par client (`0` : sans limite) |
| `TP_MAX_ACTIVE_SCANS` | `4` | Parcours simultanés au total (2 par client) |
| `TP_CLIENT_IP_HEADER` | aucun | En-tête qui porte l'adresse du client derrière un proxy de confiance (`cf-connecting-ip` derrière Cloudflare) |
| `TP_CACHE_MAX` | `3000` | Nombre de pages de liste gardées en cache |
| `TP_FETCH_TIMEOUT_MS` | `15000` | Durée maximale du téléchargement d'une page |
| `TP_LOCALE` | `en-US` | Langue annoncée par le navigateur headless |

Une valeur numérique invalide est ignorée : le défaut s'applique et le
serveur l'écrit dans son journal.

## Comment ça marche

Trustpilot protège son site avec un challenge AWS WAF : une simple requête HTTP
répond `403`. Le serveur lance donc un navigateur headless (Edge ou Chrome déjà
installé), résout le challenge une fois, puis réutilise ce contexte pour toutes
les pages, récupérées via `fetch()` dans l'onglet — pas de rendu DOM complet,
donc quelques centaines de millisecondes par page au lieu de plusieurs secondes.

Les résultats sont lus dans le JSON `__NEXT_DATA__` embarqué par la page de
recherche, puis réduits aux champs utiles (nom, domaine, note, nombre d'avis,
pays, catégories). Le reste n'est jamais transmis au navigateur.

### Optimisations

- cache mémoire LRU avec TTL (clé = recherche normalisée + page) ;
- déduplication des requêtes en vol : deux clients qui demandent la même chose
  partagent un seul téléchargement ;
- limitation de concurrence (3) et cadence (50 requêtes par minute après une
  rafale de 30) pour ne pas déclencher le blocage du pare-feu ; les parcours de
  fond laissent quelques requêtes d'avance aux recherches simples ;
- préchargement non bloquant de la page suivante ;
- clamps : pagination bornée à la dernière page réelle, paramètres validés
  côté serveur, refus immédiat en 400 sans entreprise, secteur ni texte d'avis ;
- reprise automatique : jeton WAF expiré ou challenge raté → nouveau contexte
  isolé, nouvelle tentative, puis `503` explicite ;
- recherche dans les avis : état de scan partagé par critères (pas de re-scan
  inutile), cache des pages d'avis, budget temps et plafond de pages ;
- page reçue sans données (challenge servi en `200`) : nouvelle session et
  nouvelle tentative avant d'abandonner.

### Robustesse de la recherche

- La recherche sémantique de Trustpilot ramène parfois une poignée de résultats
  là où les mots-clés en trouvent des centaines (« boulangerie paris » : 5 contre
  1 095). Sous 50 résultats, les deux sont comparées et la plus fournie est
  retenue pour toute la pagination.
- Un domaine ou une URL collée (`https://www.fnac.com/…`) ouvre directement la
  fiche de l'entreprise ; les domaines accentués sont convertis en punycode.
- Avis d'une entreprise : un domaine est essayé tel quel puis avec `www.` ; un
  nom donne la liste des entreprises, dont chaque carte ouvre les avis.

### Au-delà de 10 000 résultats

Trustpilot ne sert ni ne compte plus de 10 000 résultats par requête (500 pages
de secteur, 1000 de recherche). Une liste qui les atteint est lue en tranches,
chacune sous la fenêtre : d'abord la requête elle-même (ses 10 000 premiers
résultats, dans l'ordre demandé), puis, pour un secteur, ses sous-secteurs et
spécialités, et pour une spécialité encore saturée, les notes minimales
suivantes et les deux autres tris ; pour une recherche, chaque pays, puis les
nombres d'avis et notes minimales suivants. Une tranche n'est ouverte que
lorsqu'on l'atteint, et les entreprises déjà vues sont écartées.

Cette liste est lue à la demande, page après page (la suivante est
préchargée) : une lecture continue de milliers de pages fait refuser la
session par Trustpilot (429 après ~300 pages en 90 s). Le compteur affiche
alors « 10 000+ ».

### Recherche dans les avis

`/review/{domaine}?search=<terme>&stars=<note>&languages=<langue>` renvoie les
avis filtrés (Trustpilot entoure le terme de `<em>`), avec un compteur total.

Le serveur explore les pages de la source (recherche ou secteur), interroge les avis de
chacune et n'ajoute que celles qui ont au moins une correspondance. Un « état de
scan » est mémorisé par critères : les requêtes suivantes (page 2, 3…) reprennent
le même état, ne téléchargent que ce qui manque et partagent le travail en cours.
Une fois la première page affichée, l'interface relance d'elle-même la collecte
(`fill=1`) jusqu'à son plafond : le compteur et les pages suivent. Chaque tour est
borné par le budget temps ; la fouille s'arrête si la page est quittée.

## API

`GET /api/find?category=banking_money&country=FR&reviews=500&term=frais&rating=1&page=1`

Tous les paramètres sont facultatifs, mais il faut au moins `q`, `category` ou `term`.

- `q` — entreprise : nom, mot-clé, domaine ou URL
- `category` — identifiant de secteur Trustpilot (liste dans `/api/options`)
- `country` — code pays (`FR`…) ou continent (`europe`, `afrique`, `amerique-nord`,
  `amerique-sud`, `asie`, `oceanie`), `city` — ville en texte libre
- `stars` — `3.0`, `4.0` ou `4.5` (note minimale de l’entreprise)
- `reviews` — `25`, `50`, `100`, `250` ou `500` (avis minimum)
- `term` — texte cherché dans les avis, `rating` — note de l’avis (1 à 5),
  `lang` — langue des avis (`all`, `fr`, `en`…)
- `sort` — `relevance`, `reviews` ou `recent` (secteur ; avis d’une entreprise
  hors `reviews`)
- `page` — à partir de 1
- `fill` — `1` : une collecte avance jusqu'à son plafond, pas seulement jusqu'à la page

Renvoie `kind` (`company`, `scan` ou `list`), `items` et `pagination`. Une
collecte filtrée par le serveur (fouille des avis, ou nom et nombre d’avis
appliqués à un secteur) renvoie `collected: true` et une pagination sur ce qui
a été trouvé (`found`, `scannedBusinesses`, `totalBusinesses`, `totalAtLeast` :
ce total n'est qu'un minimum, `partial`, `capped`, `more` : la collecte peut encore
trouver des résultats, `onDemand` : liste lue page après page, sans fouille de fond).
Une liste saturée (10 000 résultats chez Trustpilot) ou sur un continent est ainsi
collectée.

`GET /api/health` — état du navigateur, du jeton et du cache.

## Limites connues

- Trustpilot ne propose que les seuils 25/50/100/250/500 avis et 3/4/4,5
  étoiles : ce sont les seuls filtres serveur disponibles.
- La pagination Trustpilot s'arrête à 10 000 résultats : au-delà, la liste est
  lue en tranches, à la demande, sans saut direct vers une page lointaine ni
  total exact. Les entreprises d'un pays hors de la liste des pays ne sont
  atteintes par une recherche saturée que dans ses 10 000 premiers résultats.
- Recherche : pas de tri, l'ordre est celui de la pertinence Trustpilot. Les
  secteurs proposent trois tris, mais aucun par note.
- Avis d'une entreprise : Trustpilot ne sert que 10 pages (200 avis) par
  combinaison de filtres ; au-delà, il exige une connexion.
- Un délai d'~2 s au tout premier appel (démarrage du navigateur + challenge).
- Trustpilot ne filtre pas un secteur par nom ni par nombre d’avis : le
  serveur parcourt alors le secteur page par page, avec le même budget que la
  fouille des avis.
- Trustpilot ne filtre qu’un pays à la fois : un continent interroge chacun de
  ses pays (25 pour l’Europe), page par page, et mêle leurs résultats.
- Fouille des avis : la couverture dépend du nombre d'entreprises ramenées
  par la recherche (plafonnée) ; chaque page utile coûte une requête par
  entreprise, d'où le cache et le budget. Un scan interrompu se reprend en
  relançant la page.

Usage raisonnable : les données sont publiques, mais il s'agit de scraping sur
des pages publiques ; garde le cache activé si tu automatises.

Projet indépendant, sans lien avec Trustpilot.

## Licence

MIT, voir `LICENSE`.
