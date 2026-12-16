import test from 'node:test';
import assert from 'node:assert/strict';
import { SlicedSource, isSaturated, RESULT_WINDOW } from '../src/slices.js';

/**
 * Fausse source : chaque tranche (nommée par `slice.name`) a `total` résultats,
 * servis par pages de `size`, plafonnés comme chez Trustpilot. Note les pages lues.
 */
function fakeSource(totals, { size = 2, window = 6, children = {} } = {}) {
  const calls = [];
  const load = async (slice, page) => {
    calls.push(`${slice.name}:${page}`);
    if (!(slice.name in totals)) throw Object.assign(new Error('introuvable'), { status: 404 });
    const total = totals[slice.name];
    const served = Math.min(total, window);
    const totalPages = Math.ceil(served / size);
    const start = (page - 1) * size;
    const items = page > totalPages ? [] : Array.from(
      { length: Math.min(size, served - start) },
      (_, i) => ({ domain: `${slice.name}-${start + i}` })
    );
    // Au-delà de la fenêtre, le compteur reste bloqué à sa taille (ici `window` joue RESULT_WINDOW).
    return { items, pagination: { totalPages, totalResults: total >= window ? RESULT_WINDOW : total } };
  };
  const refine = (slice) => (children[slice.name] ?? []).map((name) => ({ name }));
  return { calls, load, refine };
}

const domains = (payload) => payload?.items.map((b) => b.domain);

test('isSaturated : 10 000 résultats, c’est la fenêtre pleine', () => {
  assert.equal(isSaturated({ totalResults: 9999 }), false);
  assert.equal(isSaturated({ totalResults: 10000 }), true);
  assert.equal(isSaturated(undefined), false);
});

test('SlicedSource : source non saturée, les pages de la requête seule', async () => {
  const fake = fakeSource({ base: 3 });
  const source = new SlicedSource({ name: 'base' }, fake);
  const first = await source.page(1);
  assert.deepEqual(domains(first), ['base-0', 'base-1']);
  assert.deepEqual(
    [first.pagination.page, first.pagination.totalPages, first.pagination.totalResults, first.pagination.atLeast],
    [1, 2, 3, false]
  );
  const second = await source.page(2);
  assert.deepEqual(domains(second), ['base-2']);
  assert.equal(second.pagination.totalPages, 2);
  assert.equal(await source.page(3), null);
});

test('SlicedSource : une tranche saturée se poursuit dans ses sous-tranches, en profondeur', async () => {
  const fake = fakeSource(
    { base: 50, a: 20, a1: 1, b: 2 },
    { children: { base: ['a', 'b'], a: ['a1'] } }
  );
  const source = new SlicedSource({ name: 'base' }, fake);
  const pages = [];
  for (let n = 1; ; n++) {
    const payload = await source.page(n);
    if (!payload) break;
    pages.push(domains(payload));
    assert.equal(payload.pagination.atLeast, true);
    assert.equal(payload.pagination.totalResults, RESULT_WINDOW);
  }
  // base (3 pages de sa fenêtre), puis a (3 pages), a1 avant b : l'ordre suit l'arbre.
  assert.deepEqual(pages, [
    ['base-0', 'base-1'], ['base-2', 'base-3'], ['base-4', 'base-5'],
    ['a-0', 'a-1'], ['a-2', 'a-3'], ['a-4', 'a-5'],
    ['a1-0'],
    ['b-0', 'b-1'],
  ]);
});

test('SlicedSource : la dernière page annonce une suite tant qu’une tranche reste à lire', async () => {
  const fake = fakeSource({ base: 50, vide: 0 }, { children: { base: ['vide'] } });
  const source = new SlicedSource({ name: 'base' }, fake);
  const last = await source.page(3);
  assert.equal(last.pagination.totalPages, 4);
  // La tranche restante est vide : rien au-delà.
  assert.equal(await source.page(4), null);
});

test('SlicedSource : une sous-tranche introuvable est vide, la base introuvable est une erreur', async () => {
  const fake = fakeSource({ base: 50, b: 1 }, { children: { base: ['retiree', 'b'] } });
  const source = new SlicedSource({ name: 'base' }, fake);
  assert.deepEqual(domains(await source.page(4)), ['b-0']);

  const missing = new SlicedSource({ name: 'absente' }, fakeSource({}));
  await assert.rejects(missing.page(1), (err) => err.status === 404);
});

test('SlicedSource : une tranche déjà prévue n’est pas ajoutée deux fois', async () => {
  const fake = fakeSource(
    { base: 50, a: 50, b: 50, c: 1 },
    { children: { base: ['a', 'b'], a: ['c'], b: ['c'] } }
  );
  const source = new SlicedSource({ name: 'base' }, fake);
  for (let n = 1; await source.page(n); n++);
  assert.deepEqual(source.entries.map((e) => e.slice.name), ['base', 'a', 'c', 'b']);
});

test('SlicedSource : pages lues en parallèle, chaque première page une seule fois', async () => {
  const fake = fakeSource({ base: 50, a: 3 }, { children: { base: ['a'] } });
  const source = new SlicedSource({ name: 'base' }, fake);
  const pages = await Promise.all([1, 2, 3, 4, 5].map((n) => source.page(n)));
  assert.deepEqual(pages.map(domains), [
    ['base-0', 'base-1'], ['base-2', 'base-3'], ['base-4', 'base-5'], ['a-0', 'a-1'], ['a-2'],
  ]);
  assert.equal(fake.calls.filter((c) => c === 'base:1').length, 1);
  assert.equal(fake.calls.filter((c) => c === 'a:1').length, 1);
});

test('SlicedSource : une première page en échec est relue à l’appel suivant', async () => {
  const fake = fakeSource({ base: 3 });
  let fail = true;
  const load = async (slice, page) => {
    if (fail) {
      fail = false;
      throw Object.assign(new Error('503'), { status: 503 });
    }
    return fake.load(slice, page);
  };
  const source = new SlicedSource({ name: 'base' }, { load, refine: fake.refine });
  await assert.rejects(source.page(1), /503/);
  assert.deepEqual(domains(await source.page(1)), ['base-0', 'base-1']);
});
