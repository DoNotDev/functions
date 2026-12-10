// packages/functions/src/shared/ai/builtins/__tests__/search.test.ts
// search: a conversation (its text filled from history) that keeps its history: the first user
// message and the latest one are Jev's state; ranking (cut, rank and id tie-breaks, exclusion gate
// and per item, unknown field), the best group, cards of the app's kind; no item, no call.

import { describe, expect, it, vi } from 'vitest';

import type { JevAnswer, JevRequest, JevResponse } from '@donotdev/core/server';

import { contact } from '../contact';
import { buildSearchRequest, rankSearchItems, search, SEARCH_GATE_ID, searchGroup } from '../search';
import type { SearchItem, SearchSource } from '../search';
import { harness, jevResult, noul, score, t, user } from './builtinsFixture';

const brand = (id: string) => ({ id, label: `Brand ${id}`, card: { brand: id } });
const item = (id: string, extra: Partial<SearchItem> = {}): SearchItem => ({ id, text: `Item ${id}`, card: { id }, ...extra });
const base: Omit<SearchSource, 'items'> = {
  subject: 'The professional describes their clients',
  question: 'How well does this product fit the clients described?',
};
const withExclusion = { ...base, exclusion: { avoid: 'an allergy to avoid', field: 'Ingredients' } };

function answers(fits: readonly number[], excludes: Record<number, number> = {}, gate?: number): JevResponse {
  const byId: Record<string, JevAnswer> = {};
  fits.forEach((fit, index) => {
    byId[`fit_${index}`] = score(fit);
  });
  for (const [index, value] of Object.entries(excludes)) byId[`exclude_${index}`] = noul(value);
  if (gate !== undefined) byId[SEARCH_GATE_ID] = noul(gate);
  return jevResult(byId).response;
}

const ranked = (items: SearchItem[], src: Omit<SearchSource, 'items'>, response: JevResponse, cut: number) => {
  const request: JevRequest = buildSearchRequest('jev-test', { ...src, items }, ['x']);
  return rankSearchItems(request, items, response, cut).map((e) => e.item.id);
};

describe('search built-in', () => {
  it('is a conversation: history-filled, and Jev reads the first description and the latest message', async () => {
    const source = vi.fn(async () => ({ ...base, items: [item('a', { group: brand('X') }), item('b'), item('c')] }));
    const h = harness([search({ source, card: 'product', max: 2 })]);
    expect(h.ai.get('search')!.spec.fill).toEqual({ text: 'history' });
    const ctx = await h.open(user);
    h.answer(jevResult({ fit_0: score(4), fit_1: score(3), fit_2: score(1) }));
    const res = await h.run(user, ctx, 'search', { text: 'no perfume' }, {
      history: [
        { role: 'user', text: 'clients with dry skin' },
        { role: 'assistant', text: 'Here are some' },
      ],
    });
    expect(h.requests[0]!.state).toEqual({
      'The professional describes their clients: first description (verbatim)': 'clients with dry skin',
      'The professional describes their clients: latest message (verbatim), wins where it differs from the first': 'no perfume',
    });
    expect(res.body).toMatchObject({
      structuredContent: { cards: { kind: 'product', items: [{ id: 'a' }, { id: 'b' }] }, group: null },
    });
    expect(source.mock.calls[0]![0]).toMatchObject({ sub: 'u1' });
  });

  it('a first message is the only text; no item, no Jev call', async () => {
    const h = harness([search({ source: async () => ({ ...base, items: [] }), card: 'product' })]);
    const ctx = await h.open(user);
    expect((await h.run(user, ctx, 'search', { text: 'dry skin' })).body).toMatchObject({
      structuredContent: { cards: { kind: 'product', items: [] }, group: null },
    });
    expect(h.jev.call).not.toHaveBeenCalled();
    expect(buildSearchRequest('m', { ...base, items: [item('a')] }, ['dry skin']).state).toEqual({
      'The professional describes their clients (verbatim)': 'dry skin',
    });
  });

  it("no item to show (empty source, or none at the cut): the empty text and the app's actions the caller may run, no card", async () => {
    const empty = { actions: ['contact', 'unknown'] };
    const expected = {
      resultType: 'complete',
      structuredContent: { text: t('capability.search.empty'), cards: { kind: 'product', items: [] }, group: null },
      actions: [{ name: 'contact' }],
    };
    const none = harness([search({ source: async () => ({ ...base, items: [] }), card: 'product', empty }), contact({ channel: 'mailto' })]);
    expect((await none.run(user, await none.open(user), 'search', { text: 'dry skin' })).body).toMatchObject(expected);
    expect(none.jev.call).not.toHaveBeenCalled();
    const low = harness([search({ source: async () => ({ ...base, items: [item('a')] }), card: 'product', empty }), contact({ channel: 'mailto' })]);
    const ctx = await low.open(user);
    low.answer(jevResult({ fit_0: score(1) }));
    expect((await low.run(user, ctx, 'search', { text: 'dry skin' })).body).toMatchObject(expected);
  });

  it('ranks at or above the cut, score desc, then rank, then id', () => {
    const items = [item('d'), item('c', { rank: 2 }), item('b', { rank: 1 }), item('a'), item('low', { rank: 0 })];
    expect(ranked(items, base, answers([3, 3, 3, 3, 1]), 2)).toEqual(['b', 'c', 'a', 'd']);
    expect(ranked(items, base, answers([3, 3, 3, 3, 1]), 0)).toEqual(['b', 'c', 'a', 'd', 'low']);
  });

  it('exclusion: an item whose answer reaches 0.5 is dropped; an unknown field only when the gate fires', () => {
    expect(ranked([item('a', { exclusionText: 'nuts' }), item('b', { exclusionText: 'water' })], withExclusion, answers([4, 3], { 0: 0.5, 1: 0.49 }, 0), 2)).toEqual(['b']);
    const items = [item('a', { exclusionText: null }), item('b'), item('c', { exclusionText: 'water' })];
    expect(ranked(items, withExclusion, answers([4, 4, 3], { 2: 0.1 }, 0.49), 2)).toEqual(['a', 'b', 'c']);
    expect(ranked(items, withExclusion, answers([4, 4, 3], { 2: 0.1 }, 0.5), 2)).toEqual(['c']);
  });

  it('fails loud on a missing or mistyped answer, and on duplicate ids', () => {
    expect(() => ranked([item('a')], base, jevResult({}).response, 2)).toThrow();
    expect(() => ranked([item('a')], base, jevResult({ fit_0: noul(1) }).response, 2)).toThrow();
    expect(() => buildSearchRequest('m', { ...base, items: [item('a'), item('a')] }, ['x'])).toThrow(/twice/);
  });

  it('the group: best sum of its best max scores, kept only when it holds most of the shown items', () => {
    const scored = (id: string, value: number, group?: string) => ({ item: item(id, group ? { group: brand(group) } : {}), score: value });
    const list = [scored('x1', 4, 'X'), scored('y1', 3, 'Y'), scored('y2', 3, 'Y'), scored('y3', 3, 'Y'), scored('x2', 2, 'X')];
    expect(searchGroup(list, 3)?.id).toBe('Y');
    expect(searchGroup(list, 1)).toEqual(brand('X'));
    const shown = (groups: string[]) => groups.map((g, i) => scored(`i${i}`, 4 - i * 0.1, g));
    expect(searchGroup(shown(['X', 'X', 'Y']), 3)?.id).toBe('X');
    expect(searchGroup(shown(['X', 'Y']), 2)).toBeNull();
    expect(searchGroup([], 3)).toBeNull();
  });

  it('refuses a cut or max out of bounds', () => {
    expect(() => search({ source: async () => ({ ...base, items: [] }), card: 'p', cut: 5 })).toThrow();
    expect(() => search({ source: async () => ({ ...base, items: [] }), card: 'p', max: 0 })).toThrow();
  });
});
