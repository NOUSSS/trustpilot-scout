/**
 * Au-delà de 10 000 résultats, Trustpilot ne sert plus de page (500 pages de
 * secteur, 1000 de recherche) et son compteur s'arrête à 10 000. Une source
 * saturée est donc lue en tranches : la requête d'origine d'abord (ses 10 000
 * premiers résultats, dans l'ordre demandé), puis des requêtes plus étroites
 * (sous-secteur, pays, seuil plus haut, autre tri) qui en couvrent la suite.
 * Les tranches se recoupent : le collecteur écarte les entreprises déjà vues.
 */

/** Fenêtre de Trustpilot : une requête ne sert ni ne compte plus de résultats. */
export const RESULT_WINDOW = 10000;

/** La requête a-t-elle plus de résultats que Trustpilot n'en sert ? */
export const isSaturated = (pagination) => Number(pagination?.totalResults ?? 0) >= RESULT_WINDOW;

const EMPTY = { items: [], pagination: { totalPages: 0, totalResults: 0 } };

/**
 * Source lue tranche après tranche, numérotée comme une seule. Une tranche
 * saturée insère ses sous-tranches juste après elle, à la lecture de sa première
 * page : seules les tranches atteintes coûtent une requête.
 */
export class SlicedSource {
  /**
   * @param {object} base paramètres de la requête d'origine
   * @param {{
   *   load: (slice: object, page: number) => Promise<{ items: object[], pagination: object }>,
   *   refine: (slice: object, first: object) => object[],
   * }} deps `refine` donne les sous-tranches d'une tranche saturée, d'après sa première page
   */
  constructor(base, { load, refine }) {
    this.load = load;
    this.refine = refine;
    this.entries = [{ slice: base, first: null }];
    this.known = new Set([JSON.stringify(base)]);
  }

  /** Première page d'une tranche, lue une seule fois (une erreur sera relue). */
  first(entry, index) {
    if (!entry.first) {
      entry.first = this.load(entry.slice, 1).then(
        (payload) => {
          if (isSaturated(payload.pagination)) {
            const children = this.refine(entry.slice, payload).filter((slice) => {
              const key = JSON.stringify(slice);
              if (this.known.has(key)) return false;
              this.known.add(key);
              return true;
            });
            const at = this.entries.indexOf(entry) + 1;
            this.entries.splice(at, 0, ...children.map((slice) => ({ slice, first: null })));
          }
          return payload;
        },
        (err) => {
          // Sous-tranche introuvable (spécialité retirée) : elle est vide, la source continue.
          if (index > 0 && err.status === 404) return EMPTY;
          entry.first = null;
          throw err;
        }
      );
    }
    return entry.first;
  }

  /** Page `n` de la source entière, ou null au-delà de sa fin. */
  async page(n) {
    let before = 0;
    let base = null;
    for (let i = 0; i < this.entries.length; i++) {
      const entry = this.entries[i];
      const first = await this.first(entry, i);
      base ??= first;
      const pages = first.pagination.totalPages;
      if (n > before + pages) {
        before += pages;
        continue;
      }
      const local = n - before;
      const payload = local === 1 ? first : await this.load(entry.slice, local);
      // Tranches suivantes pas encore lues : elles ont peut-être des pages.
      const more = local < pages || i < this.entries.length - 1;
      return {
        ...payload,
        pagination: {
          ...payload.pagination,
          page: n,
          totalPages: more ? n + 1 : n,
          hasNext: more,
          hasPrevious: n > 1,
          // Compteur de la requête d'origine : un minimum quand elle est saturée.
          totalResults: base.pagination.totalResults,
          atLeast: isSaturated(base.pagination),
        },
      };
    }
    return null;
  }
}
