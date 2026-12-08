// packages/functions/src/supabase/ai/createChatFaqFunction.ts

/**
 * @fileoverview Knowledge answers (framework function `chatbot-faq`)
 * @description The reserved `faq` intent's answer (owner 2026-12-08): reads the bot's knowledge
 * entries of the visitor's language with the caller's own client (row-level security: a caller
 * reads only the levels they reach, a guest never a pro entry), then one Jev request picks the
 * entry the message asks, or none. The browser sends the question only, never entries. Limits:
 * the router's (`CHAT_ROUTE.RATE_LIMIT`, `GUEST_RATE_LIMIT`).
 *
 * @version 0.1.0
 * @since 0.3.3
 * @author AMBROISE PARK Consulting
 */

import { CHAT_KNOWLEDGE, CHAT_ROUTE } from '@donotdev/core/server';
import type { AIAppConfig, ChatFaqResult } from '@donotdev/core/server';

import { ChatFaqRequestSchema, chatFaqEntries, matchChatFaq } from '../../shared/ai/chatFaq.js';
import type { ChatFaqEntry } from '../../shared/ai/chatFaq.js';
import type { ChatRouteJev } from '../../shared/ai/chatRoute.js';
import { callJev } from '../../shared/ai/jev.js';
import { createSupabaseHandler } from '../baseFunction.js';
import type { RateLimitConfig } from '../utils/rateLimiter.js';
import { jevApiKey } from './createChatRouteFunction.js';

/** Options of {@link createChatFaqFunction}. */
export interface ChatFaqFunctionOptions {
  /** The app's AI configuration (`app.ts`); `jev.model` is required. */
  ai: AIAppConfig;
  /** Jev client, injectable for tests. Default `callJev`. */
  call?: ChatRouteJev['call'];
  /** Whether guests (no user session) may call it. Default `true`, limited per client IP. */
  guests?: boolean;
  /** A signed-in caller's calls, per account (`CHAT_ROUTE.RATE_LIMIT`). */
  rateLimit?: RateLimitConfig;
  /** A guest's calls, per client IP (`CHAT_ROUTE.GUEST_RATE_LIMIT`). */
  guestRateLimit?: RateLimitConfig;
}

/**
 * Creates the faq function (`CHAT_KNOWLEDGE.FAQ_FUNCTION`): `{ bot, text, language }` → the
 * matched entry `{ key, question, answer }` (null under `CHAT_ROUTE.MIN_CONFIDENCE`, or when the
 * caller reads no entry: no Jev call), Jev's confidence and cost.
 *
 * @param options - AI config, Jev client, guests, limits
 * @returns Supabase Edge Function handler
 * @throws {Error} The AI config has no Jev model; at call time, a failed read or more than
 *   `CHAT_KNOWLEDGE.ENTRIES_MAX` entries
 */
export function createChatFaqFunction(options: ChatFaqFunctionOptions) {
  const model = options.ai.jev?.model;
  if (!model) {
    throw new Error(
      `${CHAT_KNOWLEDGE.FAQ_FUNCTION}: the app's AI config has no Jev model (AIAppConfig.jev.model)`
    );
  }
  const jev: ChatRouteJev = { call: options.call ?? callJev, apiKey: jevApiKey, model };
  const guests = options.guests ?? true;
  return createSupabaseHandler(
    CHAT_KNOWLEDGE.FAQ_FUNCTION,
    ChatFaqRequestSchema,
    async (data, ctx): Promise<ChatFaqResult> => {
      const { data: rows, error } = await ctx
        .supabaseCaller()
        .from(CHAT_KNOWLEDGE.TABLE)
        .select('key, question, answer, audience')
        .eq('tenant_id', data.bot)
        .eq('language', data.language)
        .eq('kind', 'faq')
        .limit(CHAT_KNOWLEDGE.ENTRIES_MAX + 1);
      if (error) {
        throw new Error(`${CHAT_KNOWLEDGE.FAQ_FUNCTION}: knowledge read failed: ${error.message}`);
      }
      const read = (rows ?? []) as ChatFaqEntry[];
      if (read.length > CHAT_KNOWLEDGE.ENTRIES_MAX) {
        throw new Error(
          `${CHAT_KNOWLEDGE.FAQ_FUNCTION}: bot "${data.bot}" has more than ${CHAT_KNOWLEDGE.ENTRIES_MAX} knowledge entries in "${data.language}"`
        );
      }
      return matchChatFaq(jev, data.text, chatFaqEntries(read));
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
