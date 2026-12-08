/**
 * @fileoverview Unit tests for `createChatRouteFunction`: access and limits (guests allowed by
 * default, role `guest`, 10 a day per IP; signed-in callers 5 a minute per account; `guests:
 * false` = signed-in callers only; each limit overridable; no Jev model fails at creation) and
 * the unclear and abuse counters (per account, else per client IP, on a fake `rate_limits` that
 * applies `RATE_LIMIT_CHECK_SQL`'s rule: the 5th unclear within 24 hours and the 3rd abuse within
 * 30 days answered `blocked`, then `blocked` without a Jev call). The base handler is stubbed
 * (its guest path is tested in `baseFunctionGuests.test.ts`).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { createSupabaseHandler } = vi.hoisted(() => ({
  createSupabaseHandler: vi.fn(() => async () => new Response()),
}));
vi.mock('../baseFunction.js', () => ({ createSupabaseHandler }));

import { CHAT_ROUTE, JEV } from '@donotdev/core/server';
import type {
  AIAppConfig,
  ChatRouteRequest,
  ChatRouteResult,
  JevResponse,
  RequestCaller,
} from '@donotdev/core/server';

import { createChatRouteFunction } from '../ai/createChatRouteFunction.js';
import type { ChatRouteFunctionOptions } from '../ai/createChatRouteFunction.js';
import type { RateLimitConfig } from '../utils/rateLimiter.js';

const ai = { jev: { model: 'jev-test' } } as AIAppConfig;
const cost = {
  provider: 'typesafe',
  model: 'jev-test',
  inputTokens: 10,
  outputTokens: 0,
  usd: 0.00001,
};
const request: ChatRouteRequest = {
  text: 'some text',
  candidates: [{ id: 'orders', intent: 'Follow an order' }],
};

/** A Jev response choosing `choice` at 0.9. */
const jevAnswer = (choice: string): JevResponse => ({
  model: 'jev-test',
  answers: {
    route: { type: 'choice', choice, confidence: 0.9, probabilities: { [choice]: 0.9 } },
  },
  usage: { input_tokens: 10, output_tokens: 0 },
});

/**
 * In-memory `rate_limits` with `rate_limit_check` applying the framework SQL's rule
 * (`RATE_LIMIT_CHECK_SQL`): a call is counted unless the key is blocked; the call after the
 * max-th (`attempts + 1 > max`) sets the block.
 */
function fakeLimiter() {
  const rows = new Map<
    string,
    { attempts: number; windowStart: number; blockUntil: number | null }
  >();
  const rpc = vi.fn(
    async (
      _name: string,
      args: {
        p_key: string;
        p_max_attempts: number;
        p_window_ms: number;
        p_block_duration_ms: number;
      }
    ) => {
      const now = Date.now();
      const row = rows.get(args.p_key);
      if (!row) {
        rows.set(args.p_key, { attempts: 1, windowStart: now, blockUntil: null });
      } else if (row.blockUntil !== null && now < row.blockUntil) {
        // Blocked: not counted.
      } else if (row.windowStart + args.p_window_ms <= now) {
        rows.set(args.p_key, { attempts: 1, windowStart: now, blockUntil: null });
      } else {
        const blocked = row.attempts + 1 > args.p_max_attempts;
        rows.set(args.p_key, {
          attempts: row.attempts + 1,
          windowStart: row.windowStart,
          blockUntil: blocked ? now + args.p_block_duration_ms : null,
        });
      }
      const saved = rows.get(args.p_key)!;
      const allowed = saved.blockUntil === null || now >= saved.blockUntil;
      return {
        data: {
          allowed,
          remaining: allowed ? Math.max(0, args.p_max_attempts - saved.attempts) : 0,
          reset_at_epoch_ms: now,
          block_remaining_seconds: allowed ? null : 1,
        },
        error: null,
      };
    }
  );
  const from = vi.fn((_table: string) => ({
    select: (_columns: string) => ({
      eq: (_column: string, key: string) => ({
        maybeSingle: async () => {
          const row = rows.get(key);
          return {
            data: row
              ? {
                  block_until:
                    row.blockUntil === null ? null : new Date(row.blockUntil).toISOString(),
                }
              : null,
            error: null,
          };
        },
      }),
    }),
  }));
  return { rows, rpc, from, admin: { rpc, from } };
}

type Handler = (
  data: ChatRouteRequest,
  ctx: { caller: RequestCaller; supabaseAdmin: unknown }
) => Promise<ChatRouteResult>;

/** The handler `createChatRouteFunction` gives the base wrapper, with a Jev answering `choices` in turn. */
function routeHandler(
  choices: string[],
  options: Partial<ChatRouteFunctionOptions> = {}
) {
  const call = vi.fn(async () => ({
    response: jevAnswer(choices.shift() ?? 'outOfScope'),
    cost,
  }));
  createChatRouteFunction({ ai, call, ...options });
  const args = createSupabaseHandler.mock.calls.at(-1) as unknown[];
  return { handler: args[2] as Handler, call };
}

describe('createChatRouteFunction', () => {
  beforeEach(() => {
    createSupabaseHandler.mockClear();
    process.env[JEV.API_KEY_ENV] = 'key-1';
  });
  afterEach(() => {
    delete process.env[JEV.API_KEY_ENV];
  });

  it('fails loud at creation without a Jev model', () => {
    expect(() => createChatRouteFunction({ ai: {} as AIAppConfig })).toThrow(
      /Jev model/
    );
  });

  it('lets guests in by default: 10 a day per IP; signed-in callers 5 a minute per account', () => {
    createChatRouteFunction({ ai });
    const args = createSupabaseHandler.mock.calls[0] as unknown[];
    expect(args[0]).toBe(CHAT_ROUTE.FUNCTION);
    expect(args[3]).toBe('guest');
    expect(args[5]).toEqual({
      rateLimit: CHAT_ROUTE.RATE_LIMIT,
      guests: { rateLimit: CHAT_ROUTE.GUEST_RATE_LIMIT },
    });
    const day = 24 * 60 * 60 * 1000;
    expect(CHAT_ROUTE.GUEST_RATE_LIMIT).toEqual({
      maxAttempts: 10,
      windowMs: day,
      blockDurationMs: day,
    });
    expect(CHAT_ROUTE.RATE_LIMIT).toEqual({
      maxAttempts: 5,
      windowMs: 60_000,
      blockDurationMs: 60_000,
    });
  });

  it('keeps it to signed-in callers with guests: false', () => {
    createChatRouteFunction({ ai, guests: false });
    const args = createSupabaseHandler.mock.calls[0] as unknown[];
    expect(args[3]).toBe('user');
    expect(args[5]).toEqual({ rateLimit: CHAT_ROUTE.RATE_LIMIT });
  });

  it('takes the app limits (rateLimit, guestRateLimit)', () => {
    const rateLimit: RateLimitConfig = { maxAttempts: 8, windowMs: 60_000, blockDurationMs: 30_000 };
    const guestRateLimit: RateLimitConfig = {
      maxAttempts: 20,
      windowMs: 86_400_000,
      blockDurationMs: 86_400_000,
    };
    createChatRouteFunction({ ai, rateLimit, guestRateLimit });
    const args = createSupabaseHandler.mock.calls[0] as unknown[];
    expect(args[5]).toEqual({ rateLimit, guests: { rateLimit: guestRateLimit } });
  });

  it('defaults the abuse counter to 2 tolerated within 30 days, blocked 30 days', () => {
    const days30 = 30 * 24 * 60 * 60 * 1000;
    expect(CHAT_ROUTE.ABUSE_BLOCK).toEqual({
      maxAttempts: 2,
      windowMs: days30,
      blockDurationMs: days30,
    });
  });

  it('defaults the unclear counter to 4 tolerated within 24 hours, blocked 24 hours', () => {
    const day = 24 * 60 * 60 * 1000;
    expect(CHAT_ROUTE.UNCLEAR_BLOCK).toEqual({ maxAttempts: 4, windowMs: day, blockDurationMs: day });
  });

  it('routes without counting anything when the answer is neither unclear nor abuse', async () => {
    const limiter = fakeLimiter();
    const { handler } = routeHandler(['orders', 'outOfScope']);
    const ctx = { caller: { kind: 'user', uid: 'u1' } as const, supabaseAdmin: limiter.admin };
    expect(await handler(request, ctx)).toEqual({ target: 'orders', confidence: 0.9, cost });
    expect((await handler(request, ctx)).target).toBe('outOfScope');
    expect(limiter.rpc).not.toHaveBeenCalled();
    expect(limiter.from).toHaveBeenCalledWith('rate_limits');
  });

  it('the 5th unclear within 24 hours blocks the caller, then blocked without Jev', async () => {
    const limiter = fakeLimiter();
    const { handler, call } = routeHandler(['unclear', 'unclear', 'unclear', 'unclear', 'unclear', 'orders']);
    const ctx = { caller: { kind: 'guest', ip: '203.0.113.9' } as const, supabaseAdmin: limiter.admin };
    for (let i = 0; i < 4; i += 1) {
      expect(await handler(request, ctx)).toEqual({ target: CHAT_ROUTE.UNCLEAR, confidence: 0.9, cost });
    }
    expect(await handler(request, ctx)).toEqual({ target: CHAT_ROUTE.BLOCKED, confidence: null, cost });
    expect(call).toHaveBeenCalledTimes(5);
    expect(await handler(request, ctx)).toEqual({ target: CHAT_ROUTE.BLOCKED, confidence: null, cost: null });
    expect(call).toHaveBeenCalledTimes(5);
    expect([...limiter.rows.keys()]).toEqual(['chatbot-unclear_ip_203.0.113.9']);
    expect(limiter.rpc).toHaveBeenCalledWith('rate_limit_check', {
      p_key: 'chatbot-unclear_ip_203.0.113.9',
      p_max_attempts: 4,
      p_window_ms: CHAT_ROUTE.UNCLEAR_BLOCK.windowMs,
      p_block_duration_ms: CHAT_ROUTE.UNCLEAR_BLOCK.blockDurationMs,
    });
  });

  it('takes the app unclear counter (unclearBlock)', async () => {
    const limiter = fakeLimiter();
    const unclearBlock: RateLimitConfig = { maxAttempts: 1, windowMs: 60_000, blockDurationMs: 1000 };
    const { handler } = routeHandler(['unclear', 'unclear'], { unclearBlock });
    const ctx = { caller: { kind: 'user', uid: 'u3' } as const, supabaseAdmin: limiter.admin };
    expect((await handler(request, ctx)).target).toBe(CHAT_ROUTE.UNCLEAR);
    expect((await handler(request, ctx)).target).toBe(CHAT_ROUTE.BLOCKED);
    expect(limiter.rpc).toHaveBeenCalledWith(
      'rate_limit_check',
      expect.objectContaining({ p_key: 'chatbot-unclear_uid_u3', p_max_attempts: 1 })
    );
  });

  it('a signed-in caller: 1st and 2nd abuse answered abuse, the 3rd blocked, then blocked without Jev', async () => {
    const limiter = fakeLimiter();
    const { handler, call } = routeHandler(['abuse', 'abuse', 'abuse', 'orders']);
    const ctx = { caller: { kind: 'user', uid: 'u1' } as const, supabaseAdmin: limiter.admin };
    expect((await handler(request, ctx)).target).toBe(CHAT_ROUTE.ABUSE);
    expect((await handler(request, ctx)).target).toBe(CHAT_ROUTE.ABUSE);
    expect(await handler(request, ctx)).toEqual({ target: CHAT_ROUTE.BLOCKED, confidence: null, cost });
    expect(call).toHaveBeenCalledTimes(3);
    expect(await handler(request, ctx)).toEqual({ target: CHAT_ROUTE.BLOCKED, confidence: null, cost: null });
    expect(call).toHaveBeenCalledTimes(3);
    expect(limiter.rpc).toHaveBeenCalledTimes(3);
    expect(limiter.rpc).toHaveBeenCalledWith('rate_limit_check', {
      p_key: 'chatbot-abuse_uid_u1',
      p_max_attempts: 2,
      p_window_ms: CHAT_ROUTE.ABUSE_BLOCK.windowMs,
      p_block_duration_ms: CHAT_ROUTE.ABUSE_BLOCK.blockDurationMs,
    });
  });

  it('a guest is counted per client IP; another caller is not affected', async () => {
    const limiter = fakeLimiter();
    const { handler, call } = routeHandler(['abuse', 'abuse', 'abuse', 'orders']);
    const guest = {
      caller: { kind: 'guest', ip: '203.0.113.7' } as const,
      supabaseAdmin: limiter.admin,
    };
    await handler(request, guest);
    await handler(request, guest);
    expect((await handler(request, guest)).target).toBe(CHAT_ROUTE.BLOCKED);
    expect([...limiter.rows.keys()]).toEqual(['chatbot-abuse_ip_203.0.113.7']);
    const other = {
      caller: { kind: 'guest', ip: '198.51.100.1' } as const,
      supabaseAdmin: limiter.admin,
    };
    expect((await handler(request, other)).target).toBe('orders');
    expect(call).toHaveBeenCalledTimes(4);
  });

  it('takes the app abuse counter (abuseBlock)', async () => {
    const limiter = fakeLimiter();
    const abuseBlock: RateLimitConfig = {
      maxAttempts: 1,
      windowMs: 60_000,
      blockDurationMs: 1000,
    };
    const { handler } = routeHandler(['abuse', 'abuse'], { abuseBlock });
    const ctx = { caller: { kind: 'user', uid: 'u2' } as const, supabaseAdmin: limiter.admin };
    expect((await handler(request, ctx)).target).toBe(CHAT_ROUTE.ABUSE);
    expect((await handler(request, ctx)).target).toBe(CHAT_ROUTE.BLOCKED);
    expect(limiter.rpc).toHaveBeenCalledWith(
      'rate_limit_check',
      expect.objectContaining({ p_max_attempts: 1, p_block_duration_ms: 1000 })
    );
  });

  it('fails loud when the block cannot be read, before any Jev call', async () => {
    const { handler, call } = routeHandler(['orders']);
    const admin = {
      from: () => ({
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: null, error: { message: 'down' } }),
          }),
        }),
      }),
    };
    await expect(
      handler(request, { caller: { kind: 'user', uid: 'u1' }, supabaseAdmin: admin })
    ).rejects.toThrow(/down/);
    expect(call).not.toHaveBeenCalled();
  });
});
