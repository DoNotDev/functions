// packages/functions/src/supabase/ai/createChatRouteFunction.ts

/**
 * @fileoverview Chatbot typed-text router - Supabase Edge Function factory
 * @description The framework's `chatbot-route` function (`CHAT_ROUTE.FUNCTION`): a visitor's
 * (guest or signed-in) typed text and the current candidates in; the outcome (a candidate id,
 * `outOfScope`, `unclear`, `abuse`, or `blocked`) and the Jev cost out. Calls are limited per
 * caller (`CHAT_ROUTE.RATE_LIMIT` per account, `CHAT_ROUTE.GUEST_RATE_LIMIT` per guest IP); every
 * `unclear` and every `abuse` is counted per caller (the account, else the client IP) on the
 * framework's Postgres rate limiter (`CHAT_ROUTE.UNCLEAR_BLOCK`, `CHAT_ROUTE.ABUSE_BLOCK`); a
 * blocked caller gets `blocked` without a Jev call. The model is the app's
 * (`AIAppConfig.jev.model`), the key the Jev secret (`JEV.API_KEY_ENV`, read per call).
 *
 * @version 0.3.0
 * @since 0.3.3
 * @author AMBROISE PARK Consulting
 */

import { CHAT_ROUTE, JEV, rateLimitKey } from '@donotdev/core/server';
import type { AIAppConfig, ChatRouteResult } from '@donotdev/core/server';

import { ChatRouteRequestSchema, routeChatText } from '../../shared/ai/chatRoute.js';
import type { ChatRouteJev } from '../../shared/ai/chatRoute.js';
import { getDenoEnv } from '../../shared/denoEnv.js';
import { callJev } from '../../shared/ai/jev.js';
import { createSupabaseHandler } from '../baseFunction.js';
import {
  checkRateLimitWithPostgres,
  isRateLimitBlocked,
} from '../utils/rateLimiter.js';
import type { RateLimitConfig } from '../utils/rateLimiter.js';

/** Options of {@link createChatRouteFunction}. */
export interface ChatRouteFunctionOptions {
  /** The app's AI configuration (`app.ts`); `jev.model` is required. */
  ai: AIAppConfig;
  /** Jev client, injectable for tests. Default `callJev`. */
  call?: ChatRouteJev['call'];
  /**
   * Whether guests (callers with no user session) may call the function. Default `true`: they
   * are limited per client IP (`guestRateLimit`); the tree's `freeText.when` still decides who
   * sees the typing bar. `false`: signed-in callers only (anonymous sign-ins count), a call
   * without a session gets 401.
   */
  guests?: boolean;
  /** A signed-in caller's calls, per account (`CHAT_ROUTE.RATE_LIMIT`: 5 a minute). */
  rateLimit?: RateLimitConfig;
  /** A guest's calls, per client IP (`CHAT_ROUTE.GUEST_RATE_LIMIT`: 10 a day). */
  guestRateLimit?: RateLimitConfig;
  /**
   * The unclear counter (`CHAT_ROUTE.UNCLEAR_BLOCK`: 4 unclear messages tolerated within 24
   * hours, the 5th blocks the caller for 24 hours). `maxAttempts` is the number tolerated: the
   * limiter blocks the next one.
   */
  unclearBlock?: RateLimitConfig;
  /**
   * The abuse counter (`CHAT_ROUTE.ABUSE_BLOCK`: 2 abuses tolerated within 30 days, the 3rd blocks
   * the caller for 30 days). `maxAttempts` is the number of abuses tolerated: the limiter blocks
   * the next one.
   */
  abuseBlock?: RateLimitConfig;
}

/**
 * The Jev key (`JEV.API_KEY_ENV`), read per call: a missing secret fails that call, never the
 * cold start. Shared by the faq function.
 *
 * @returns The key
 * @throws {Error} The variable is missing
 */
export function jevApiKey(): string {
  const key =
    typeof globalThis !== 'undefined' && 'Deno' in globalThis
      ? getDenoEnv()?.get(JEV.API_KEY_ENV)
      : typeof process !== 'undefined'
        ? process.env[JEV.API_KEY_ENV]
        : undefined;
  if (!key) throw new Error(`Missing environment variable: ${JEV.API_KEY_ENV}`);
  return key;
}

/**
 * Create the bot's typed-text router (Supabase Edge Function). Guests and signed-in callers by
 * default: a guest (no user session) is limited per client IP (`guestRateLimit`, default
 * `CHAT_ROUTE.GUEST_RATE_LIMIT`: 10 a day), a signed-in caller per account (`rateLimit`, default
 * `CHAT_ROUTE.RATE_LIMIT`: 5 a minute); `guests: false` keeps it to signed-in callers (anonymous
 * sign-ins count). Body validated (`ChatRouteRequestSchema`: text and candidates within
 * `CHAT_ROUTE` limits, unique ids, `outOfScope` / `unclear` / `abuse` / `blocked` reserved).
 * Counted answers, one rule for both: a caller (the account, else the client IP) whose unclear
 * counter (`rate_limits` key `chatbot-unclear_uid_<id>` / `chatbot-unclear_ip_<ip>`) or abuse
 * counter (`chatbot-abuse_…`) is blocked gets `{ target: 'blocked', cost: null }` without a Jev
 * call; every `unclear` and every `abuse` answer counts one on its counter, and the one that
 * reaches the block (default: the 5th unclear within 24 hours, the 3rd abuse within 30 days) is
 * answered `blocked` too. Needs the limiter's migration (`RATE_LIMIT_CHECK_SQL`), like every
 * framework function.
 *
 * @param options - The app's AI config (`ai.jev.model`), guest access (`guests`, default true),
 *   the four limits (`rateLimit`, `guestRateLimit`, `unclearBlock`, `abuseBlock`; defaults in
 *   `CHAT_ROUTE`)
 * @returns `(req: Request) => Promise<Response>` handler for `Deno.serve`
 * @throws {Error} When `ai.jev` is missing (at creation: fail loud)
 *
 * @example
 * ```typescript
 * // supabase/functions/chatbot-route/index.ts
 * import { createChatRouteFunction } from '@donotdev/functions/supabase';
 * import { AI_CONFIG } from '../../../src/config/app.ts';
 *
 * Deno.serve(createChatRouteFunction({ ai: AI_CONFIG }));
 * // signed-in visitors only: createChatRouteFunction({ ai: AI_CONFIG, guests: false })
 * // 20 messages a day per guest IP:
 * // createChatRouteFunction({
 * //   ai: AI_CONFIG,
 * //   guestRateLimit: { maxAttempts: 20, windowMs: 86_400_000, blockDurationMs: 86_400_000 },
 * // })
 * // secret: TYPESAFE_API_KEY
 * ```
 */
export function createChatRouteFunction(options: ChatRouteFunctionOptions) {
  const model = options.ai.jev?.model;
  if (!model) {
    throw new Error(
      `${CHAT_ROUTE.FUNCTION}: the app's AI config has no Jev model (AIAppConfig.jev.model)`
    );
  }
  const jev: ChatRouteJev = {
    call: options.call ?? callJev,
    apiKey: jevApiKey,
    model,
  };
  const guests = options.guests ?? true;
  /** The counted answers: each one's rate-limiter operation and block. */
  const counters: ReadonlyMap<string, { operation: string; limit: RateLimitConfig }> = new Map([
    [
      CHAT_ROUTE.UNCLEAR,
      { operation: CHAT_ROUTE.UNCLEAR_KEY, limit: options.unclearBlock ?? CHAT_ROUTE.UNCLEAR_BLOCK },
    ],
    [
      CHAT_ROUTE.ABUSE,
      { operation: CHAT_ROUTE.ABUSE_KEY, limit: options.abuseBlock ?? CHAT_ROUTE.ABUSE_BLOCK },
    ],
  ]);
  return createSupabaseHandler(
    CHAT_ROUTE.FUNCTION,
    ChatRouteRequestSchema,
    async (data, ctx): Promise<ChatRouteResult> => {
      for (const { operation } of counters.values()) {
        if (await isRateLimitBlocked(ctx.supabaseAdmin, rateLimitKey(operation, ctx.caller))) {
          return { target: CHAT_ROUTE.BLOCKED, confidence: null, cost: null };
        }
      }
      const result = await routeChatText(jev, data);
      const counter = counters.get(result.target);
      if (!counter) return result;
      const counted = await checkRateLimitWithPostgres(
        ctx.supabaseAdmin,
        rateLimitKey(counter.operation, ctx.caller),
        counter.limit
      );
      return counted.allowed
        ? result
        : { target: CHAT_ROUTE.BLOCKED, confidence: null, cost: result.cost };
    },
    guests ? 'guest' : 'user',
    undefined,
    {
      rateLimit: options.rateLimit ?? CHAT_ROUTE.RATE_LIMIT,
      ...(guests
        ? { guests: { rateLimit: options.guestRateLimit ?? CHAT_ROUTE.GUEST_RATE_LIMIT } }
        : {}),
    }
  );
}
