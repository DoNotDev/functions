// packages/functions/src/shared/ai/__tests__/chatRoute.test.ts
// The chatbot's typed-text router: request limits, the one Jev request (candidates plus none),
// none / low confidence, one call with the key. Jev is injected: no network.

import * as v from 'valibot';
import { describe, expect, it } from 'vitest';

import type { JevAnswer, JevRequest, JevResponse } from '@donotdev/core/server';

import {
  ChatRouteRequestSchema,
  buildChatRouteRequest,
  chatRouteTarget,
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
const choice = (id: string, confidence: number): JevAnswer => ({
  type: 'choice',
  choice: id,
  confidence,
  probabilities: {},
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

  it('accepts a request within the limits', () => {
    expect(v.safeParse(ChatRouteRequestSchema, route).success).toBe(true);
  });

  it('refuses out-of-bounds text and candidates, duplicate ids and the reserved none', () => {
    const bad = [
      { ...route, text: 'x'.repeat(301) },
      { ...route, text: '   ' },
      { ...route, candidates: [] },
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
      { ...route, candidates: [{ id: 'none', intent: 'x' }] },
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

  it('one choice question: the candidates, plus none; the text is the state', () => {
    const built = buildChatRouteRequest(model, request);
    expect(built.model).toBe(model);
    expect(built.state).toBe('my parcel is late');
    expect(Object.keys(built.questions)).toEqual(['route']);
    const question = built.questions.route;
    if (!question || question.type !== 'choice')
      throw new Error('choice expected');
    expect(question.criteria).toEqual({
      orders: 'Follow an order',
      shipping: 'Shipping costs',
      none: 'None of these: the message asks for something else',
    });
  });

  it('returns the chosen candidate; none or confidence under 0.5 is null', () => {
    expect(chatRouteTarget(response({ route: choice('orders', 0.8) }))).toBe(
      'orders'
    );
    expect(chatRouteTarget(response({ route: choice('orders', 0.5) }))).toBe(
      'orders'
    );
    expect(
      chatRouteTarget(response({ route: choice('orders', 0.49) }))
    ).toBeNull();
    expect(
      chatRouteTarget(response({ route: choice('none', 0.99) }))
    ).toBeNull();
    expect(() => chatRouteTarget(response({ route: score(1) }))).toThrow();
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
    expect(await routeChatText(jev, request)).toEqual({
      target: 'shipping',
      cost,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.apiKey).toBe('key-1');
  });
});
