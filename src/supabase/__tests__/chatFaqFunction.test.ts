/**
 * @fileoverview Unit tests for `createChatFaqFunction` (the reserved `faq` intent): creation needs
 * a Jev model; the router's limits; the caller's own client reads the entries (row-level
 * security: a guest reads public rows only, never a pro entry); one Jev choice among the entries'
 * questions or « none »; a match at or above `CHAT_ROUTE.MIN_CONFIDENCE` is the entry verbatim,
 * else none; a key at two levels the caller reads is the highest level's; no entry, no call; more
 * rows than `CHAT_KNOWLEDGE.ENTRIES_MAX` fail loud. Jev and the caller's client are fakes; the
 * base handler is stubbed.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { createSupabaseHandler } = vi.hoisted(() => ({
  createSupabaseHandler: vi.fn(() => async () => new Response()),
}));
vi.mock('../baseFunction.js', () => ({ createSupabaseHandler }));

import { CHAT_KNOWLEDGE, CHAT_ROUTE, JEV } from '@donotdev/core/server';
import type {
  AIAppConfig,
  ChatAudience,
  ChatFaqRequest,
  ChatFaqResult,
  JevRequest,
  JevResponse,
  RequestCaller,
} from '@donotdev/core/server';

import { createChatFaqFunction } from '../ai/createChatFaqFunction.js';

const ai: AIAppConfig = { jev: { model: 'jev-test' } };
const request: ChatFaqRequest = { bot: 'shop', text: 'when does my parcel arrive?', language: 'en' };
const jevCost = { provider: 'typesafe', model: 'jev-test', inputTokens: 100, outputTokens: 0, usd: 0.0001 };

/** A stored row: bot, language, level, rule, key, question, answer. */
interface Row {
  tenantId: string;
  language: string;
  audience: ChatAudience;
  ruleTier: string | null;
  kind: 'faq';
  key: string;
  question: string;
  answer: string;
}
const row = (audience: ChatAudience, key: string, answer: string, language = 'en'): Row => ({
  tenantId: 'shop',
  language,
  audience,
  ruleTier: audience === 'pro' ? 'pro' : null,
  kind: 'faq',
  key,
  question: `Question ${key}?`,
  answer,
});
const rows: Row[] = [
  row('public', 'delivery', 'We ship in 48 hours.'),
  row('public', 'returns', 'Returns within 30 days.'),
  row('pro', 'delivery', 'Pro orders ship in 24 hours.'),
  row('pro', 'moq', 'The minimum order is 50 units.'),
  row('public', 'delivery', 'Livraison en 48 heures.', 'fr'),
];

/**
 * The caller's client: row-level security as the database applies it (a caller reads the rows
 * whose rule they pass: `tier` the caller's tier), then the query's filters.
 */
function callerClient(tier: string | null) {
  const filters: [string, unknown][] = [];
  let limit = Infinity;
  const query = {
    select: vi.fn(() => query),
    eq: vi.fn((column: string, value: unknown) => {
      filters.push([column, value]);
      return query;
    }),
    limit: vi.fn((count: number) => {
      limit = count;
      return query;
    }),
    then: (resolve: (result: { data: unknown[]; error: null }) => void) =>
      resolve({
        data: rows
          .filter((r) => r.ruleTier === null || r.ruleTier === tier)
          .filter((r) =>
            filters.every(([column, value]) => r[(column === 'tenant_id' ? 'tenantId' : column) as keyof Row] === value)
          )
          .slice(0, limit),
        error: null,
      }),
  };
  const from = vi.fn(() => query);
  return { client: () => ({ from }), from };
}

type Handler = (
  data: ChatFaqRequest,
  ctx: { caller: RequestCaller; supabaseAdmin: unknown; supabaseCaller: () => unknown }
) => Promise<ChatFaqResult>;

/** The handler, with a Jev answering `choice` at `confidence`. */
function faqHandler(choice: (request: JevRequest) => string, confidence: number) {
  const call = vi.fn(async (jevRequest: JevRequest) => ({
    response: {
      model: 'jev-test',
      answers: { faq: { type: 'choice', choice: choice(jevRequest), confidence } },
      usage: { input_tokens: 100, output_tokens: 0 },
    } as JevResponse,
    cost: jevCost,
  }));
  createChatFaqFunction({ ai, call });
  const args = createSupabaseHandler.mock.calls.at(-1) as unknown[];
  return { handler: args[2] as Handler, call };
}

/** The Jev option id whose question is `question`. */
const optionOf = (question: string) => (jevRequest: JevRequest) => {
  const criteria = (jevRequest.questions.faq as { criteria: Record<string, string> }).criteria;
  return Object.keys(criteria).find((id) => criteria[id] === question) ?? 'missing';
};

const guest: RequestCaller = { kind: 'guest', ip: '1.2.3.4' };
const user: RequestCaller = { kind: 'user', uid: 'u1' };

describe('createChatFaqFunction', () => {
  beforeEach(() => {
    createSupabaseHandler.mockClear();
    process.env[JEV.API_KEY_ENV] = 'jev-key';
  });
  afterEach(() => {
    delete process.env[JEV.API_KEY_ENV];
  });

  it("fails loud without a Jev model; guests in, the router's limits", () => {
    expect(() => createChatFaqFunction({ ai: {} })).toThrow(/Jev model/);
    createChatFaqFunction({ ai });
    const args = createSupabaseHandler.mock.calls.at(-1) as unknown[];
    expect(args[0]).toBe(CHAT_KNOWLEDGE.FAQ_FUNCTION);
    expect(args[3]).toBe('guest');
    expect(args[5]).toEqual({
      rateLimit: CHAT_ROUTE.RATE_LIMIT,
      guests: { rateLimit: CHAT_ROUTE.GUEST_RATE_LIMIT },
    });
  });

  it("a match: the entry verbatim, read with the caller's client for the bot, language and kind; one Jev choice among the questions or none", async () => {
    const { handler, call } = faqHandler(optionOf('Question delivery?'), 0.9);
    const db = callerClient(null);
    const admin = { from: vi.fn() };
    const result = await handler(request, { caller: guest, supabaseAdmin: admin, supabaseCaller: db.client });
    expect(result).toEqual({
      match: { key: 'delivery', question: 'Question delivery?', answer: 'We ship in 48 hours.' },
      confidence: 0.9,
      cost: jevCost,
    });
    expect(db.from).toHaveBeenCalledWith(CHAT_KNOWLEDGE.TABLE);
    expect(admin.from).not.toHaveBeenCalled();
    const jevRequest = call.mock.calls[0]![0];
    expect(jevRequest.state).toBe(request.text);
    expect(Object.values((jevRequest.questions.faq as { criteria: Record<string, string> }).criteria)).toEqual([
      'Question delivery?',
      'Question returns?',
      'None of these questions: the message asks something else',
    ]);
  });

  it('a guest never gets a pro entry (row-level security on the read); a pro gets the pro answer of a key at both levels', async () => {
    const proOnly = faqHandler(optionOf('Question moq?'), 0.95);
    const asGuest = await proOnly.handler(request, {
      caller: guest,
      supabaseAdmin: {},
      supabaseCaller: callerClient(null).client,
    });
    expect(asGuest.match).toBeNull();
    const asPro = await proOnly.handler(request, {
      caller: user,
      supabaseAdmin: {},
      supabaseCaller: callerClient('pro').client,
    });
    expect(asPro.match?.answer).toBe('The minimum order is 50 units.');

    const delivery = faqHandler(optionOf('Question delivery?'), 0.9);
    const pro = await delivery.handler(request, {
      caller: user,
      supabaseAdmin: {},
      supabaseCaller: callerClient('pro').client,
    });
    expect(pro.match?.answer).toBe('Pro orders ship in 24 hours.');
  });

  it('no match: « none », or a choice under MIN_CONFIDENCE; no entry in the language: no Jev call', async () => {
    const none = faqHandler(() => 'none', 0.9);
    const ctx = { caller: guest, supabaseAdmin: {}, supabaseCaller: callerClient(null).client };
    expect((await none.handler(request, ctx)).match).toBeNull();
    const doubtful = faqHandler(optionOf('Question delivery?'), CHAT_ROUTE.MIN_CONFIDENCE - 0.01);
    expect(await doubtful.handler(request, ctx)).toMatchObject({ match: null, cost: jevCost });
    const empty = faqHandler(() => 'none', 0.9);
    expect(await empty.handler({ ...request, language: 'de' }, ctx)).toEqual({ match: null, confidence: null, cost: null });
    expect(empty.call).not.toHaveBeenCalled();
  });

  it(`more than ${CHAT_KNOWLEDGE.ENTRIES_MAX} rows in a language fail loud`, async () => {
    const many = Array.from({ length: CHAT_KNOWLEDGE.ENTRIES_MAX + 1 }, (_, i) => row('public', `k${i}`, 'a'));
    rows.push(...many);
    try {
      const { handler } = faqHandler(() => 'none', 0.9);
      await expect(
        handler(request, { caller: guest, supabaseAdmin: {}, supabaseCaller: callerClient(null).client })
      ).rejects.toThrow(/more than 100 knowledge entries/);
    } finally {
      rows.splice(rows.length - many.length, many.length);
    }
  });
});
