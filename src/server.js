import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG } from './config.js';
import { session } from './browser.js';
import { TtlCache, Limiter, Pacer, cached, prefetch } from './cache.js';
import {
  normalizeFindParams,
  needsServerFilter,
  needsProfile,
  profileMatches,
  searchSource,
  categorySource,
  companyReviewParams,
  scanReviewParams,
  buildPath,
  buildCategoryPath,
  buildCompanyPath,
  parseSearchPage,
  parseCategoryPage,
  parseCompanyPage,
  TRUST_SCORES,
  REVIEW_COUNTS,
  REVIEW_STARS,
  REVIEW_LANGUAGES,
  SORTS,
  CLAIMED,
  REPLIES,
  COUNTRIES,
  CONTINENTS,
  CATEGORIES,
  continentCountries,
  mergeCountryPages,
  refineCategorySlice,
  refineSearchSlice,
} from './trustpilot.js';
import { Collector, reviewMatches } from './reviews.js';
import { SlicedSource, isSaturated } from './slices.js';
import { RateLimiter } from './ratelimit.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(here, '..', 'public');

const app = express();
app.disable('x-powered-by');

/**
 * Politique de sécurité du contenu : la page ne charge que ses propres
 * scripts, les polices Google et les logos Trustpilot. Filet de sécurité
 * autour des avis, écrits par des internautes et insérés dans la page.
 */
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' https://fonts.googleapis.com",
  "font-src https://fonts.gstatic.com",
  "img-src 'self' data: https://consumersiteimages.trustpilot.net",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

app.use((req, res, next) => {
  res.set({
    'Content-Security-Policy': CONTENT_SECURITY_POLICY,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  next();
});

const cache = new TtlCache({ ttlMs: CONFIG.cacheTtlMs, maxEntries: CONFIG.cacheMaxEntries });
const reviewCache = new TtlCache({
  ttlMs: CONFIG.reviewCacheTtlMs,
  maxEntries: CONFIG.reviewCacheMax,
});
/** Mode retenu (sémantique ou mots-clés) par recherche, pour une pagination stable. */
const plans = new TtlCache({ ttlMs: CONFIG.cacheTtlMs, maxEntries: CONFIG.cacheMaxEntries });
/** Sources découpées en tranches, par pays : l'ordre de leurs tranches reste le même d'une requête à l'autre. */
const sources = new TtlCache({ ttlMs: CONFIG.cacheTtlMs, maxEntries: 200 });
const limiter = new Limiter(CONFIG.maxConcurrency, {
  pacer: new Pacer({ perMin: CONFIG.pacePerMin, burst: CONFIG.paceBurst, reserve: CONFIG.paceReserve }),
});
const rateLimiter = new RateLimiter({ max: CONFIG.rateLimitPerMin, windowMs: 60 * 1000 });
/** Pages lues pour un parcours : elles passent après les recherches simples. */
const BACKGROUND = { background: true };

/** Identité d'un client pour les garde-fous : l'en-tête du proxy de confiance, sinon l'adresse de la connexion. */
const clientKey = (req) =>
  (CONFIG.clientIpHeader && req.get(CONFIG.clientIpHeader)) || req.socket.remoteAddress || 'inconnu';

/**
 * Télécharge et lit une page. Une page sans données (challenge servi en 200,
 * page tronquée) relance une fois la session avant d'abandonner.
 */
async function fetchParsed(pathname, parse) {
  const { html, generation } = await session.fetchPage(pathname);
  try {
    return parse(html);
  } catch (err) {
    if (!err.retryable) throw err;
    console.warn('[parse] page inattendue, nouvelle session:', pathname);
    await session.resetAuth(generation);
    return parse((await session.fetchPage(pathname)).html);
  }
}

/** Clé de cache : le parseur et le chemin de la page. */
const cacheKey = (pathname, parse) => `${parse.name} ${pathname}`;

/** Charge une page (cache + single-flight). */
async function load(store, pathname, parse, options) {
  const { value, hit, shared } = await cached(
    store,
    limiter,
    cacheKey(pathname, parse),
    () => fetchParsed(pathname, parse),
    options
  );
  return { payload: value, hit, shared };
}

const cacheState = (loaded) => (loaded.hit ? 'hit' : loaded.shared ? 'shared' : 'miss');

/** En dessous de ce nombre de résultats, la recherche sémantique est comparée aux mots-clés. */
const SEMANTIC_MIN_RESULTS = 50;

/**
 * Choisit entre recherche sémantique et recherche par mots-clés.
 * La sémantique ramène parfois une poignée de résultats là où les mots-clés
 * en trouvent des centaines (« boulangerie paris » : 5 contre 1 095).
 */
async function searchPlan(params, options) {
  const first = { ...params, page: 1 };
  const key = buildPath(first, { semantic: false });
  const known = plans.get(key);
  if (known) return known;

  const semantic = await load(cache, buildPath(first), parseSearchPage, options);
  let plan = { semantic: true };
  const total = semantic.payload.pagination.totalResults;
  if (semantic.payload.source.searchMode !== 'domain' && total < SEMANTIC_MIN_RESULTS) {
    try {
      const keyword = await load(cache, key, parseSearchPage, options);
      if (keyword.payload.pagination.totalResults > total) plan = { semantic: false };
    } catch {
      /* les mots-clés ont échoué : on garde la sémantique */
    }
  }
  plans.set(key, plan);
  return plan;
}

/** Page de résultats d'entreprises, dans le mode retenu pour cette recherche. */
async function loadSearch(params, options) {
  // Plan déjà connu : la page entre dans la file du limiteur sans attendre un tour,
  // donc avant les fiches lancées juste après elle (préchargement d'un parcours).
  const plan =
    plans.get(buildPath({ ...params, page: 1 }, { semantic: false })) ?? (await searchPlan(params, options));
  const pathname = buildPath(params, plan);
  return { ...(await load(cache, pathname, parseSearchPage, options)), plan };
}

const collector = new Collector();

/** Préchauffe la page suivante (une seule requête, non bloquante). */
function prefetchNext(pathname, parse) {
  setImmediate(() => prefetch(cache, limiter, cacheKey(pathname, parse), () => fetchParsed(pathname, parse)));
}

const errorStatus = (err) => (err.status && err.status >= 400 && err.status < 600 ? err.status : 500);

app.get('/api/health', (req, res) => {
  res.json({ ok: true, ...session.status, cache: cache.size, uptime: process.uptime() });
});

app.get('/api/options', (req, res) => {
  res.json({
    stars: TRUST_SCORES,
    reviews: REVIEW_COUNTS,
    reviewStars: REVIEW_STARS,
    reviewLanguages: REVIEW_LANGUAGES,
    sorts: SORTS,
    claimed: CLAIMED,
    replies: REPLIES,
    countries: COUNTRIES,
    continents: CONTINENTS.map(({ id, name }) => ({ id, name })),
    categories: CATEGORIES,
  });
});

if (process.env.NODE_ENV !== 'production') {
  app.get('/api/_debug/expire', async (req, res) => {
    const cookies = (await session.context?.cookies().catch(() => [])) ?? [];
    for (const c of cookies.filter((x) => x.name === 'aws-waf-token')) {
      await session.context.deleteCookie(c).catch(() => {});
    }
    session.tokenAt = 0;
    res.json({ ok: true, ...session.status });
  });
}

const fold = (s) =>
  String(s ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');

/** Fiche d'un domaine saisi : tel quel, puis avec « www. ». null si Trustpilot ne la connaît pas. */
async function loadDomain(domain, params) {
  const candidates = domain.startsWith('www.') ? [domain] : [domain, `www.${domain}`];
  for (const candidate of candidates) {
    try {
      return await load(reviewCache, buildCompanyPath(candidate, params), parseCompanyPage);
    } catch (err) {
      if (err.status !== 404) throw err;
    }
  }
  return null;
}

/**
 * Source d'entreprises dans un pays : le secteur s'il est choisi, sinon la
 * recherche. Saturée (plus de 10 000 résultats), elle se poursuit en tranches.
 */
function countrySource(p) {
  const fromCategory = Boolean(p.category);
  const base = fromCategory ? categorySource(p) : searchSource(p);
  const key = JSON.stringify([fromCategory, base]);
  let source = sources.get(key);
  if (!source) {
    source = fromCategory
      ? new SlicedSource(base, {
          load: async (slice, page) =>
            (await load(cache, buildCategoryPath({ ...slice, page }), parseCategoryPage, BACKGROUND)).payload,
          refine: refineCategorySlice,
        })
      : new SlicedSource(base, {
          load: async (slice, page) => (await loadSearch({ ...slice, page }, BACKGROUND)).payload,
          refine: refineSearchSlice,
        });
    sources.set(key, source);
  }
  return source;
}

/** Page `n` de la source dans un pays, ou null au-delà de sa fin. */
const loadCountrySource = (p, page) => countrySource(p).page(page);

/**
 * Page `n` de la source. Pour un continent, la page `n` de chacun de ses pays
 * qui en a autant. Une erreur passagère fait échouer la page entière : relue,
 * les pays déjà lus ressortent du cache.
 */
async function loadSource(p, page) {
  // La recherche par ville ignore le pays : la même page servirait pour chaque pays.
  const countries = p.category || !p.city ? continentCountries(p.country) : null;
  if (!countries) {
    return (
      (await loadCountrySource(p, page)) ?? { items: [], pagination: { page, totalPages: 0, totalResults: 0 } }
    );
  }
  let notFound = null;
  const read = async (country) => {
    try {
      return await loadCountrySource({ ...p, country }, page);
    } catch (err) {
      if (err.status !== 404) throw err;
      notFound = err;
      return null;
    }
  };
  const pages = await Promise.all(countries.map(read));
  // Secteur inconnu partout : même erreur que pour un seul pays.
  if (page === 1 && notFound && pages.every((first) => !first)) throw notFound;
  return mergeCountryPages(pages, page, { byReviews: Boolean(p.category) && p.sort === 'reviews' });
}

/** Filtre appliqué par le serveur quand Trustpilot ne sait pas le faire (secteur). */
function keepFor(p) {
  if (!needsServerFilter(p)) return () => true;
  const needle = fold(p.q);
  const minReviews = Number(p.numberOfReviews || 0);
  return (b) =>
    b.reviews >= minReviews && (!needle || fold(b.name).includes(needle) || fold(b.domain).includes(needle));
}

/** Avis d'une entreprise (saisie = domaine ou URL), avec tous les filtres d'avis. */
async function findCompany(p) {
  const params = companyReviewParams(p);
  let loaded = await loadDomain(p.domain, params);
  if (!loaded) {
    const err = new Error(`Aucune fiche Trustpilot pour ${p.domain}`);
    err.status = 404;
    throw err;
  }
  const domain = loaded.payload.business.domain;
  const lastPage = loaded.payload.pagination.totalPages;
  const page = Math.min(p.page, Math.max(lastPage, 1));
  if (page !== p.page) {
    loaded = await load(reviewCache, buildCompanyPath(domain, { ...params, page }), parseCompanyPage);
  }
  const final = loaded.payload;
  return {
    kind: 'company',
    params: { ...p, page },
    business: final.business,
    items: final.reviews,
    pagination: { ...final.pagination, page, hasNext: page < lastPage, hasPrevious: page > 1 },
    cache: cacheState(loaded),
  };
}

/**
 * Liste directe : Trustpilot applique tous les filtres, sa pagination fait foi.
 * Au-delà de 10 000 résultats, il n'en sert plus : la liste est collectée en tranches.
 */
async function findList(p, owner, signal) {
  const fromCategory = Boolean(p.category);
  const loadPage = (page) =>
    fromCategory
      ? load(cache, buildCategoryPath({ ...categorySource(p), page }), parseCategoryPage)
      : loadSearch({ ...searchSource(p), page });

  let loaded = await loadPage(p.page);
  const lastPage = loaded.payload.pagination.totalPages;
  const page = Math.min(p.page, Math.max(lastPage, 1));
  // Page demandée au-delà du total : on récupère la dernière réelle.
  if (page !== p.page) loaded = await loadPage(page);
  if (isSaturated(loaded.payload.pagination)) return findCollected(p, owner, signal);
  const final = loaded.payload;
  // Trustpilot renvoie la page demandée même au-delà du total : on s'aligne sur la réelle.
  const pagination = { ...final.pagination, page, hasNext: page < lastPage, hasPrevious: page > 1 };
  if (pagination.hasNext) {
    if (fromCategory) prefetchNext(buildCategoryPath({ ...categorySource(p), page: page + 1 }), parseCategoryPage);
    else prefetchNext(buildPath({ ...searchSource(p), page: page + 1 }, loaded.plan), parseSearchPage);
  }

  return {
    kind: 'list',
    params: { ...p, page },
    items: final.items,
    pagination,
    cache: cacheState(loaded),
  };
}

/**
 * Collecte filtrée par le serveur : fouille des avis (`scan`), filtre
 * d'appoint sur un secteur ou filtre de profil (`list`). Pagination propre,
 * sur ce qui a été trouvé.
 */
async function findCollected(p, owner, signal) {
  const scan = p.kind === 'scan';
  const profile = needsProfile(p);
  const perPage = scan ? CONFIG.reviewPerPage : 20;
  // Liste sans filtre du serveur (source saturée, continent) : lue à la demande, page
  // après page, sans fouille de fond. Une lecture continue de milliers de pages fait
  // refuser la session par Trustpilot (429 après ~300 pages en 90 s, mesuré le 2026-12-16).
  // Les tranches se recoupent : des pages lues en double sont prévues dans le plafond.
  const onDemand = !scan && !profile && !needsServerFilter(p);
  const maxHits = onDemand ? CONFIG.listMaxHits : CONFIG.reviewMaxHits;
  // Fiche lue pour chaque entreprise : avis filtrés pour une fouille, sinon les
  // plus récents. Même page que la fiche ouverte ensuite : elle sortira du cache.
  const readCompany = async (business) => {
    const params = scan ? scanReviewParams(p) : companyReviewParams({ ...p, page: 1 });
    const path = buildCompanyPath(business.domain, params);
    return (await load(reviewCache, path, parseCompanyPage, BACKGROUND)).payload;
  };
  const job = {
    loadPage: (page) => loadSource(p, page),
    // Même cache et même single-flight que `loadPage` : la lecture qui suit retombe sur cette requête.
    preload: (page) => loadSource(p, page),
    keep: (() => {
      const keep = keepFor(p);
      return scan ? (b) => b.reviews > 0 && keep(b) : keep;
    })(),
    enrich: scan
      ? async (business) => {
          const page = await readCompany(business);
          if (profile && !profileMatches(p, page)) return null;
          const { total, matches } = reviewMatches(page);
          return total ? { ...business, matchCount: total, snippets: matches } : null;
        }
      : profile
        ? async (business) => (profileMatches(p, await readCompany(business)) ? business : null)
        : null,
    maxHits,
    maxPages: onDemand ? Math.ceil(maxHits / 10) * 2 : CONFIG.reviewMaxScanPages,
  };
  const key = JSON.stringify([
    p.kind, p.q, p.category, p.country, p.city, p.trustscore, p.numberOfReviews,
    p.category ? p.sort : '', p.term, p.phrase, p.rating, p.language, p.claimed, p.replies,
  ]);
  const fresh = !collector.peek(key);
  // Pages de résultats maximum : celles que remplit le plafond de résultats.
  const maxPage = Math.ceil(maxHits / perPage);
  const page = Math.min(p.page, maxPage);
  const needed = p.fill && !onDemand ? maxHits : page * perPage + 1;
  const state = await collector.ensure(key, job, needed, { owner, signal });

  // Page au-delà des résultats disponibles : on retombe sur la dernière utile.
  // La dernière page de la source peut dépasser le plafond : on n'en sert que le plafond.
  const hits = state.hits.slice(0, maxHits);
  const lastUseful = Math.max(1, Math.ceil(hits.length / perPage));
  const current = Math.min(page, lastUseful);
  const offset = (current - 1) * perPage;
  // La requête peut revenir avant la fin de la page du parcours : ses drapeaux ne sont
  // pas encore posés. Plafond déjà atteint : il sera « capped » et rien de plus ne sera
  // servi ; sinon les fiches restantes de la page peuvent encore donner des résultats.
  const full = state.hits.length >= maxHits;
  const capped = state.capped || (full && !state.exhausted);
  // Des entreprises en attente (avis illisibles pour l'instant) : relancer peut encore en
  // trouver, sauf au plafond, où un résultat de plus ne serait jamais servi.
  const more =
    !full &&
    ((!state.exhausted && !state.capped) ||
      Boolean(state.running) ||
      state.pending.length > 0 ||
      state.deferred.length > 0);

  return {
    kind: p.kind,
    collected: true,
    params: { ...p, page: current },
    items: hits.slice(offset, offset + perPage),
    pagination: {
      page: current,
      perPage,
      found: hits.length,
      // Entreprises examinées : celles remises à plus tard n'en sont pas encore.
      scannedBusinesses: state.examined,
      totalBusinesses: state.totalSource,
      totalAtLeast: state.totalAtLeast,
      hasNext: hits.length > offset + perPage || (more && current < maxPage),
      hasPrevious: current > 1,
      exhausted: state.exhausted,
      capped,
      more,
      partial: state.partial && more,
      onDemand,
    },
    cache: fresh ? 'miss' : 'shared',
  };
}

/** Limite de débit par client, avant toute validation : une requête refusée ne coûte rien. */
app.use('/api/find', (req, res, next) => {
  const wait = CONFIG.rateLimitPerMin > 0 ? rateLimiter.take(clientKey(req)) : 0;
  if (!wait) return next();
  res.set('Retry-After', String(wait));
  res.status(429).json({ error: `Trop de requêtes : réessaie dans ${wait} s` });
});

app.get('/api/find', async (req, res) => {
  let params;
  try {
    params = normalizeFindParams(new URLSearchParams(req.query));
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  }

  // Client parti avant la réponse (recherche remplacée, onglet fermé) : son parcours n'a plus à continuer pour lui.
  const gone = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) gone.abort();
  });

  try {
    let body;
    if (params.kind === 'company') body = await findCompany(params);
    else if (
      params.kind === 'scan' ||
      needsServerFilter(params) ||
      needsProfile(params) ||
      // Un continent rassemble plusieurs pays : sa pagination est celle du serveur.
      continentCountries(params.country)
    ) {
      body = await findCollected(params, clientKey(req), gone.signal);
    }
    else body = await findList(params, clientKey(req), gone.signal);
    res.set('Cache-Control', body.collected ? 'no-store' : 'public, max-age=60');
    res.json(body);
  } catch (err) {
    const status = errorStatus(err);
    if (err.retryAfter) res.set('Retry-After', String(err.retryAfter));
    res.status(status).json({
      error:
        status === 404 && params.category && params.kind !== 'company'
          ? 'Ce secteur n’existe pas (ou plus) sur Trustpilot'
          : err.message || 'Erreur inattendue',
    });
  }
});

// Composants de UI SDK (vercel-labs/ui), servis depuis le paquet : la CSP reste sur 'self'.
app.use(
  '/ui-sdk',
  express.static(path.join(here, '..', 'node_modules', '@ui-sdk', 'web', 'browser'))
);

app.use(
  express.static(publicDir, {
    setHeaders(res, filePath) {
      if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
    },
  })
);

const server = app.listen(CONFIG.port, CONFIG.host, () => {
  console.log(`Trustpilot Scout sur http://${CONFIG.host}:${CONFIG.port}`);
});

async function shutdown() {
  server.close();
  await session.close();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
