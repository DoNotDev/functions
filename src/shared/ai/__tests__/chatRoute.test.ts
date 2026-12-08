// packages/functions/src/shared/ai/__tests__/chatRoute.test.ts
// The chatbot's typed-text router: request limits, the one Jev request (candidates plus the three
// reserved answers outOfScope, unclear and abuse, always), low confidence is out of scope, one
// call with the key. Jev is injected: no network.

import * as v from 'valibot';
import { describe, expect, it } from 'vitest';

import type { JevAnswer, JevRequest, JevResponse } from '@donotdev/core/server';

import {
  ChatRouteRequestSchema,
  buildChatRouteRequest,
  chatRouting,
  routeChatText,
} from '../chatRoute';
import type { ChatRouteJev } from '../chatRoute';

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
const choice = (
  id: string,
  confidence: number,
  probabilities: Record<string, number> = {}
): JevAnswer => ({
  type: 'choice',
  choice: id,
  confidence,
  probabilities,
});
const score = (value: number): JevAnswer => ({
  type: 'score',
  score: value,
  confidence: 0.9,
  legend: {},
  probabilities: {},
});

describe('ChatRouteRequestSchema', () => {
  const route = {
    text: 'where is my order',
    candidates: [{ id: 'orders', intent: 'Follow an order' }],
  };

  it('accepts a request within the limits, and one without candidates', () => {
    expect(v.safeParse(ChatRouteRequestSchema, route).success).toBe(true);
    expect(
      v.safeParse(ChatRouteRequestSchema, { ...route, candidates: [] }).success
    ).toBe(true);
  });

  it('refuses out-of-bounds text and candidates, duplicate ids and the reserved ids', () => {
    const bad = [
      { ...route, text: 'x'.repeat(301) },
      { ...route, text: '   ' },
      {
        ...route,
        candidates: Array.from({ length: 41 }, (_, i) => ({
          id: `c${i}`,
          intent: 'x',
        })),
      },
      {
        ...route,
        candidates: [
          { id: 'a', intent: 'x' },
          { id: 'a', intent: 'y' },
        ],
      },
      { ...route, candidates: [{ id: 'outOfScope', intent: 'x' }] },
      { ...route, candidates: [{ id: 'unclear', intent: 'x' }] },
      { ...route, candidates: [{ id: 'abuse', intent: 'x' }] },
      { ...route, candidates: [{ id: 'blocked', intent: 'x' }] },
      { ...route, candidates: [{ id: 'a', intent: 'x'.repeat(301) }] },
    ];
    for (const body of bad) {
      expect(v.safeParse(ChatRouteRequestSchema, body).success).toBe(false);
    }
  });
});

describe('route', () => {
  const request = {
    text: 'my parcel is late',
    candidates: [
      { id: 'orders', intent: 'Follow an order' },
      { id: 'shipping', intent: 'Shipping costs' },
    ],
  };

  it('one choice question: the candidates, then outOfScope, unclear and abuse; the text is the state', () => {
    const built = buildChatRouteRequest(model, request);
    expect(built.model).toBe(model);
    expect(built.state).toBe('my parcel is late');
    expect(Object.keys(built.questions)).toEqual(['route']);
    const question = built.questions.route;
    if (!question || question.type !== 'choice')
      throw new Error('choice expected');
    expect(Object.keys(question.criteria)).toEqual([
      'orders',
      'shipping',
      'outOfScope',
      'unclear',
      'abuse',
    ]);
    expect(question.criteria.orders).toBe('Follow an order');
    expect(question.criteria.outOfScope).toMatch(/real question or request/);
    expect(question.criteria.unclear).toMatch(/gibberish/);
    expect(question.criteria.abuse).toMatch(/insults/);
    expect(question.criteria.abuse).toMatch(/prompt injection/);
  });

  it('offers the three reserved answers on a call without candidates too', () => {
    const question = buildChatRouteRequest(model, {
      text: 'hello',
      candidates: [],
    }).questions.route;
    if (question?.type !== 'choice') throw new Error('choice expected');
    expect(Object.keys(question.criteria)).toEqual(['outOfScope', 'unclear', 'abuse']);
  });

  it('returns the chosen candidate, outOfScope, unclear or abuse; any answer under 0.5 is outOfScope', () => {
    const target = (id: string, confidence: number) =>
      chatRouting(response({ route: choice(id, confidence) })).target;
    expect(target('orders', 0.8)).toBe('orders');
    expect(target('orders', 0.5)).toBe('orders');
    expect(target('orders', 0.49)).toBe('outOfScope');
    expect(target('outOfScope', 0.99)).toBe('outOfScope');
    expect(target('unclear', 0.99)).toBe('unclear');
    // A doubtful unclear or abuse is never counted toward a block.
    expect(target('unclear', 0.49)).toBe('outOfScope');
    expect(target('abuse', 0.9)).toBe('abuse');
    expect(target('abuse', 0.49)).toBe('outOfScope');
    expect(() => chatRouting(response({ route: score(1) }))).toThrow();
  });

  it("carries Jev's confidence in the answer it chose, also under the threshold", () => {
    expect(chatRouting(response({ route: choice('intent:thanks', 0.94) }))).toEqual({
      target: 'intent:thanks',
      confidence: 0.94,
    });
    expect(chatRouting(response({ route: choice('orders', 0.31) }))).toEqual({
      target: 'outOfScope',
      confidence: 0.31,
    });
  });

  it('calls Jev once with the key and returns the target and the cost', async () => {
    const calls: Array<{ request: JevRequest; apiKey: string }> = [];
    const jev: ChatRouteJev = {
      model,
      apiKey: () => 'key-1',
      call: async (jevRequest, options) => {
        calls.push({ request: jevRequest, apiKey: options.apiKey });
        return { response: response({ route: choice('shipping', 0.9) }), cost };
      },
    };
    expect(await routeChatText(jev, request)).toEqual({ target: 'shipping', confidence: 0.9, cost });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.apiKey).toBe('key-1');
  });
});
