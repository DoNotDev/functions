// packages/functions/src/shared/ai/__tests__/chatPropose.test.ts
// The chatbot's scored proposals: request limits, the one Jev request (state, fit and exclusion
// questions), ranking (cut, max, rank and id tie-breaks, exclusion gate and per item, unknown
// exclusion field), group choice, one call with the key and long context. Jev is injected: no network.

import * as v from 'valibot';
import { describe, expect, it } from 'vitest';

import { CHAT_ROUTE } from '@donotdev/core/server';
import type {
  ChatProposeItem,
  ChatProposeRequest,
  ChatProposeSource,
  JevAnswer,
  JevRequest,
  JevResponse,
} from '@donotdev/core/server';

import {
  CHAT_PROPOSE_GATE_ID,
  ChatProposeRefusedError,
  ChatProposeRequestSchema,
  buildChatProposeRequest,
  buildChatProposeState,
  chatProposeGroup,
  proposeChatItems,
  rankChatProposeItems,
} from '../chatPropose';
import type { ChatProposeJev } from '../chatPropose';

const model = 'jev-test';
const cost = {
  provider: 'typesafe',
  model,
  inputTokens: 1000,
  outputTokens: 0,
  usd: 0.000042,
};
const response = (byId: Record<string, JevAnswer>): JevResponse => ({
  model,
  answers: byId,
  usage: { input_tokens: 1000, output_tokens: 0 },
});
const score = (value: number): JevAnswer => ({
  type: 'score',
  score: value,
  confidence: 0.9,
  legend: {},
  probabilities: {},
});
const noul = (value: number): JevAnswer => ({ type: 'noul', noul: value });

const brand = (id: string) => ({
  id,
  label: `Brand ${id}`,
  card: { brand: id },
});
const item = (
  id: string,
  extra: Partial<ChatProposeItem> = {}
): ChatProposeItem => ({ id, text: `Item ${id}`, card: { id }, ...extra });

const source: ChatProposeSource = {
  items: async () => [],
  subject: 'The professional describes their clients',
  question: 'How well does this product fit the clients described?',
};
const withExclusion: ChatProposeSource = {
  ...source,
  exclusion: { avoid: 'an allergy to avoid', field: 'Ingredients' },
};

/** Fit answers by item index; exclusion answers by item index; the gate. */
function answers(
  fits: readonly number[],
  excludes: Record<number, number> = {},
  gate?: number
): JevResponse {
  const byId: Record<string, JevAnswer> = {};
  fits.forEach((fit, index) => {
    byId[`fit_${index}`] = score(fit);
  });
  for (const [index, value] of Object.entries(excludes))
    byId[`exclude_${index}`] = noul(value);
  if (gate !== undefined) byId[CHAT_PROPOSE_GATE_ID] = noul(gate);
  return response(byId);
}

describe('ChatProposeRequestSchema', () => {
  const body = {
    source: 'products',
    texts: ['dry skin, vegan'],
    cut: 2,
    max: 3,
    language: 'fr',
  };

  it('accepts a request within the limits', () => {
    expect(v.safeParse(ChatProposeRequestSchema, body).success).toBe(true);
    expect(
      v.safeParse(ChatProposeRequestSchema, {
        ...body,
        texts: ['first', 'x'.repeat(CHAT_ROUTE.TEXT_MAX)],
        cut: 0,
        max: 10,
      }).success
    ).toBe(true);
  });

  it('refuses out-of-bounds texts, cut, max, source and language', () => {
    const bad = [
      { ...body, texts: [] },
      { ...body, texts: ['a', 'b', 'c'] },
      { ...body, texts: ['x'.repeat(CHAT_ROUTE.TEXT_MAX + 1)] },
      { ...body, texts: ['   '] },
      { ...body, cut: -1 },
      { ...body, cut: 5 },
      { ...body, cut: 1.5 },
      { ...body, max: 0 },
      { ...body, max: 11 },
      { ...body, source: '' },
      { ...body, source: 'x'.repeat(121) },
      { ...body, language: '' },
      { ...body, language: undefined },
    ];
    for (const request of bad) {
      expect(v.safeParse(ChatProposeRequestSchema, request).success).toBe(
        false
      );
    }
  });
});

describe('Jev request', () => {
  it('state: one text verbatim; two: first and latest', () => {
    expect(buildChatProposeState('Subject', ['one'])).toEqual({
      'Subject (verbatim)': 'one',
    });
    const two = buildChatProposeState('Subject', ['first', 'latest']);
    expect(Object.values(two)).toEqual(['first', 'latest']);
    expect(Object.keys(two)[1]).toMatch(/latest message.*wins/);
  });

  it('one fit question per item; no exclusion questions without a rule', () => {
    const built = buildChatProposeRequest(
      model,
      source,
      [item('a'), item('b', { exclusionText: 'water' })],
      ['dry skin']
    );
    expect(built.request.model).toBe(model);
    expect(Object.keys(built.request.questions)).toEqual(['fit_0', 'fit_1']);
    const fit = built.request.questions.fit_0;
    if (fit?.type !== 'score') throw new Error('score expected');
    expect(fit.instructions).toBe(`Item a\n\n${source.question}`);
    expect(fit.criteria).toHaveLength(5);
  });

  it('with a rule: the gate, and an exclusion question per item with a known field', () => {
    const built = buildChatProposeRequest(
      model,
      withExclusion,
      [
        item('a', { exclusionText: 'water, nuts' }),
        item('b', { exclusionText: null }),
        item('c'),
      ],
      ['no nuts']
    );
    expect(Object.keys(built.request.questions).sort()).toEqual(
      [CHAT_PROPOSE_GATE_ID, 'exclude_0', 'fit_0', 'fit_1', 'fit_2'].sort()
    );
    const exclude = built.request.questions.exclude_0;
    if (exclude?.type !== 'noul') throw new Error('noul expected');
    expect(exclude.instructions).toContain(
      'Ingredients of this item: water, nuts'
    );
  });

  it('refuses duplicate item ids', () => {
    expect(() =>
      buildChatProposeRequest(model, source, [item('a'), item('a')], ['x'])
    ).toThrow(/twice/);
  });
});

describe('ranking', () => {
  const ids = (list: ReturnType<typeof rankChatProposeItems>) =>
    list.map((entry) => entry.item.id);

  it('keeps items at or above the cut, score desc, then rank, then id', () => {
    const items = [
      item('d'),
      item('c', { rank: 2 }),
      item('b', { rank: 1 }),
      item('a'),
      item('low', { rank: 0 }),
    ];
    const built = buildChatProposeRequest(model, source, items, ['x']);
    const ranked = rankChatProposeItems(built, answers([3, 3, 3, 3, 1]), 2);
    expect(ids(ranked)).toEqual(['b', 'c', 'a', 'd']);
    expect(ranked.every((entry) => entry.score === 3)).toBe(true);
    expect(
      ids(rankChatProposeItems(built, answers([3, 3, 3, 3, 1]), 0))
    ).toEqual(['b', 'c', 'a', 'd', 'low']);
  });

  it('drops an item whose exclusion answer reaches 0.5, whatever the gate', () => {
    const items = [
      item('a', { exclusionText: 'nuts' }),
      item('b', { exclusionText: 'water' }),
    ];
    const built = buildChatProposeRequest(model, withExclusion, items, ['x']);
    expect(
      ids(
        rankChatProposeItems(built, answers([4, 3], { 0: 0.5, 1: 0.49 }, 0), 2)
      )
    ).toEqual(['b']);
  });

  it('an item with an unknown field (null or absent) is dropped only when the gate fires', () => {
    const items = [
      item('a', { exclusionText: null }),
      item('b'),
      item('c', { exclusionText: 'water' }),
    ];
    const built = buildChatProposeRequest(model, withExclusion, items, ['x']);
    expect(
      ids(rankChatProposeItems(built, answers([4, 4, 3], { 2: 0.1 }, 0.49), 2))
    ).toEqual(['a', 'b', 'c']);
    expect(
      ids(rankChatProposeItems(built, answers([4, 4, 3], { 2: 0.1 }, 0.5), 2))
    ).toEqual(['c']);
  });

  it('fails loud on a missing or mistyped answer', () => {
    const built = buildChatProposeRequest(model, source, [item('a')], ['x']);
    expect(() => rankChatProposeItems(built, response({}), 2)).toThrow();
    expect(() =>
      rankChatProposeItems(built, response({ fit_0: noul(1) }), 2)
    ).toThrow();
  });
});

describe('group', () => {
  const scored = (id: string, value: number, group?: string) => ({
    item: item(id, group ? { group: brand(group) } : {}),
    score: value,
  });

  it('highest sum of its best max scores, among every eligible item', () => {
    // X: 4 + 2 = 6 with max 2 (third item not counted); Y: 3 + 3 + 3 → 6 with max 2, 9 with max 3.
    const ranked = [
      scored('x1', 4, 'X'),
      scored('y1', 3, 'Y'),
      scored('y2', 3, 'Y'),
      scored('y3', 3, 'Y'),
      scored('x2', 2, 'X'),
      scored('x3', 2, 'X'),
    ];
    expect(chatProposeGroup(ranked, 3)?.id).toBe('Y');
    // Tie at 6: the group whose best item ranks first.
    expect(chatProposeGroup(ranked, 2)?.id).toBe('X');
    expect(chatProposeGroup(ranked, 1)).toEqual(brand('X'));
  });

  it('null when no eligible item has a group, or nothing passed', () => {
    expect(chatProposeGroup([scored('a', 4)], 3)).toBeNull();
    expect(chatProposeGroup([], 3)).toBeNull();
  });
});

describe('proposeChatItems', () => {
  const request: ChatProposeRequest = {
    source: 'products',
    texts: ['dry skin'],
    cut: 2,
    max: 2,
    language: 'fr',
  };

  function jevReturning(result: JevResponse) {
    const calls: Array<{
      request: JevRequest;
      apiKey: string;
      long?: boolean;
    }> = [];
    const jev: ChatProposeJev = {
      model,
      apiKey: () => 'key-1',
      call: async (jevRequest, options) => {
        calls.push({
          request: jevRequest,
          apiKey: options.apiKey,
          long: options.longContext,
        });
        return { response: result, cost };
      },
    };
    return { jev, calls };
  }

  it('one call with the key: items cut to max, the group among all eligible items, the cost', async () => {
    const items = [
      item('a', { group: brand('X') }),
      item('b', { group: brand('Y') }),
      item('c', { group: brand('Y') }),
      item('d', { group: brand('Y') }),
    ];
    const seen: unknown[] = [];
    const src: ChatProposeSource = {
      ...source,
      items: async (ctx) => {
        seen.push(ctx);
        return items;
      },
    };
    const { jev, calls } = jevReturning(answers([4, 3, 3, 1]));
    const result = await proposeChatItems(jev, src, request, { userId: 'u1' });
    expect(seen).toEqual([{ userId: 'u1', language: 'fr' }]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.apiKey).toBe('key-1');
    expect(calls[0]?.long).toBe(false);
    expect(result).toEqual({
      items: [
        { id: 'a', score: 4, card: { id: 'a' } },
        { id: 'b', score: 3, card: { id: 'b' } },
      ],
      group: brand('Y'),
      cost,
    });
  });

  it('no item: no call, nothing proposed, no cost', async () => {
    const { jev, calls } = jevReturning(answers([]));
    expect(
      await proposeChatItems(jev, source, request, { userId: 'u1' })
    ).toEqual({ items: [], group: null, cost: null });
    expect(calls).toHaveLength(0);
  });

  it('sends the long-context header over 200 000 characters', async () => {
    const long = [item('a', { text: 'x'.repeat(200_001) })];
    const { jev, calls } = jevReturning(answers([3]));
    await proposeChatItems(
      jev,
      { ...source, items: async () => long },
      request,
      { userId: 'u1' }
    );
    expect(calls[0]?.long).toBe(true);
  });

  it('lets a source refusal through', async () => {
    const { jev } = jevReturning(answers([]));
    const refusing: ChatProposeSource = {
      ...source,
      items: async () => {
        throw new ChatProposeRefusedError('not_pro');
      },
    };
    await expect(
      proposeChatItems(jev, refusing, request, { userId: 'u1' })
    ).rejects.toMatchObject({ code: 'not_pro' });
  });
});
