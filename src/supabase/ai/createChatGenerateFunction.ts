// packages/functions/src/supabase/ai/createChatGenerateFunction.ts

/**
 * @fileoverview Chatbot freestyle replies - Supabase Edge Function factory
 * @description The framework's `chatbot-generate` function (`CHAT_GENERATE.FUNCTION`): the
 * release (bot, version, language), the `generate` step's id and the visitor's (guest or
 * signed-in) message in; the reply, whether its Jev check refused it, and the cost out. The step
 * is read from the release rows the caller may read (the caller's own access: row-level
 * security), picked like the widget's (`pickChatRelease`), rendered server-side
 * (`renderChatGenerateStep`, `{{app}}` the app's name): the client sends no instruction, source
 * or tier. The model is the
 * app's for the step's tier (`resolveModelForTier(ai.tiers, tier, 'chatbot_generate')`), called
 * through Anthropic `messages.create` (key `ANTHROPIC_API_KEY`); the check is one Jev yes/no
 * question (`AIAppConfig.jev.model`, key `JEV.API_KEY_ENV`). Calls are limited per caller
 * (`CHAT_GENERATE.RATE_LIMIT` per account, `GUEST_RATE_LIMIT` per guest IP) and capped per day
 * (`DAILY_CAP`, the account, else the client IP).
 *
 * @version 0.1.0
 * @since 0.3.3
 * @author AMBROISE PARK Consulting
 */

import Anthropic from '@anthropic-ai/sdk';

import {
  CHAT_GENERATE,
  CHAT_RELEASES_TABLE,
  JEV,
  pickChatRelease,
  rateLimitKey,
} from '@donotdev/core/server';
import type {
  AIAppConfig,
  AIModelPrice,
  ChatGenerateResult,
  ChatRelease,
} from '@donotdev/core/server';

import {
  ChatGenerateRequestSchema,
  generateChatReply,
  renderChatGenerateStep,
} from '../../shared/ai/chatGenerate.js';
import type { ChatGenerateDeps, ChatGenerateLLM } from '../../shared/ai/chatGenerate.js';
import type { ChatRouteJev } from '../../shared/ai/chatRoute.js';
import { classifyAIError, mapClassifiedToHTTP } from '../../shared/ai/classifyAIError.js';
import { callJev } from '../../shared/ai/jev.js';
import { resolveModelForTier } from '../../shared/ai/resolveModelTier.js';
import { getDenoEnv } from '../../shared/denoEnv.js';
import { createSupabaseHandler } from '../baseFunction.js';
import { checkRateLimitWithPostgres } from '../utils/rateLimiter.js';
import type { RateLimitConfig } from '../utils/rateLimiter.js';

/** Options of {@link createChatGenerateFunction}. */
export interface ChatGenerateFunctionOptions {
  /**
   * The app's AI configuration (`app.ts`): `tiers` (a model per tier), `prices` (one per tier
   * model) and `jev.model` (the check) are required.
   */
  ai: AIAppConfig;
  /** The app's name (`appConfig.app.name`): the value of `{{app}}` in the step's texts. */
  app: string;
  /** The model call, injectable for tests. Default Anthropic `messages.create` (`ANTHROPIC_API_KEY`). */
  llm?: ChatGenerateLLM;
  /** Jev client, injectable for tests. Default `callJev`. */
  call?: ChatRouteJev['call'];
  /** Whether guests (no user session) may call it. Default `true`, limited per client IP. */
  guests?: boolean;
  /** Most tokens of a reply (`CHAT_GENERATE.MAX_TOKENS`: 400). */
  maxTokens?: number;
  /** Time the model call and the check may take (`CHAT_GENERATE.TIMEOUT_MS`: 15 s). */
  timeoutMs?: number;
  /** A signed-in caller's calls, per account (`CHAT_GENERATE.RATE_LIMIT`: 5 a minute). */
  rateLimit?: RateLimitConfig;
  /** A guest's calls, per client IP (`CHAT_GENERATE.GUEST_RATE_LIMIT`: 10 a day). */
  guestRateLimit?: RateLimitConfig;
  /** Every caller's calls in a day (`CHAT_GENERATE.DAILY_CAP`: 50). */
  dailyCap?: RateLimitConfig;
}

/** An environment variable (Deno or Node); throws when it is missing. */
function requireEnv(name: string): string {
  const value =
    typeof globalThis !== 'undefined' && 'Deno' in globalThis
      ? getDenoEnv()?.get(name)
      : typeof process !== 'undefined'
        ? process.env[name]
        : undefined;
  if (!value) throw new Error(`Missing environment variable: ${name}`);
  return value;
}

/**
 * The model call through Anthropic `messages.create` (no SDK retry: a retry is a second paid call).
 *
 * @param apiKey - Anthropic key
 * @returns Model call
 */
function anthropicChatLLM(apiKey: string): ChatGenerateLLM {
  const anthropic = new Anthropic({ apiKey, maxRetries: 0 });
  return async ({ model, system, text, maxTokens, signal }) => {
    const response = await anthropic.messages.create(
      { model, max_tokens: maxTokens, system, messages: [{ role: 'user', content: text }] },
      { signal }
    );
    const block = response.content.find((part) => part.type === 'text');
    if (!block || block.type !== 'text') throw new Error('No text in the model reply');
    return {
      text: block.text.trim(),
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
    };
  };
}

/** Columns of a release row, as `ChatRelease`. */
const RELEASE_COLUMNS =
  'tenantId:tenant_id, version, audience, language, namespace, tree, messages, contract, config';

/** A JSON error response. */
const failure = (status: number, error: Record<string, unknown>) =>
  new Response(JSON.stringify({ error }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

/**
 * Create the bot's freestyle replies function (Supabase Edge Function). Guests and signed-in
 * callers by default (`guests: false`: signed-in only), each limited (`rateLimit`,
 * `guestRateLimit`) and capped per day (`dailyCap`, rate-limiter key
 * `chatbot-generate-day_uid_<id>` / `_ip_<ip>`: over it, HTTP 429 `{ error: { code: 'daily_cap' } }`).
 * No release row of the bot, version and language the caller may read: HTTP 404
 * `{ error: { code: 'release' } }`; the step missing from it or no `generate` step: HTTP 400
 * `{ error: { code: 'step' } }`; a text over `CHAT_ROUTE.TEXT_MAX`: HTTP 400 (the body check).
 * A failed or timed-out model or Jev call answers its classified error (`classifyAIError`, HTTP
 * `mapClassifiedToHTTP`): the bot goes to the step's `onError`. Needs the limiter's migration
 * (`RATE_LIMIT_CHECK_SQL`), like every framework function.
 *
 * @param options - The app's AI config (`tiers`, `prices`, `jev.model`), its name, guest access, limits
 * @returns `(req: Request) => Promise<Response>` handler for `Deno.serve`
 * @throws {Error} At creation: no Jev model, no tier model, a tier model without a price, or (with
 *   the default model call) no `ANTHROPIC_API_KEY`
 *
 * @example
 * ```typescript
 * // supabase/functions/chatbot-generate/index.ts
 * import { createChatGenerateFunction } from '@donotdev/functions/supabase';
 * import { AI_CONFIG, APP_NAME } from '../../../src/config/app.ts';
 *
 * Deno.serve(createChatGenerateFunction({ ai: AI_CONFIG, app: APP_NAME }));
 * // AI_CONFIG: { tiers: { fast: '<model id>' }, prices: { '<model id>': { inputUsdPer1M, outputUsdPer1M } }, jev: { model } }
 * // secrets: ANTHROPIC_API_KEY, TYPESAFE_API_KEY (SUPABASE_ANON_KEY: set by Supabase)
 * ```
 */
export function createChatGenerateFunction(options: ChatGenerateFunctionOptions) {
  const { ai } = options;
  const jevModel = ai.jev?.model;
  if (!jevModel) {
    throw new Error(
      `${CHAT_GENERATE.FUNCTION}: the app's AI config has no Jev model (AIAppConfig.jev.model)`
    );
  }
  const tiers = ai.tiers ?? {};
  if (Object.keys(tiers).length === 0) {
    throw new Error(`${CHAT_GENERATE.FUNCTION}: the app's AI config has no tier model (AIAppConfig.tiers)`);
  }
  const price = (model: string): AIModelPrice => {
    const found = ai.prices?.[model];
    if (!found) {
      throw new Error(`${CHAT_GENERATE.FUNCTION}: model "${model}" has no price (AIAppConfig.prices)`);
    }
    return found;
  };
  Object.values(tiers).forEach((model) => price(model));
  const deps: ChatGenerateDeps = {
    llm: options.llm ?? anthropicChatLLM(requireEnv(CHAT_GENERATE.API_KEY_ENV)),
    model: (tier) => resolveModelForTier(tiers, tier, CHAT_GENERATE.MODEL_FUNCTION),
    price,
    jev: {
      call: options.call ?? callJev,
      apiKey: () => requireEnv(JEV.API_KEY_ENV),
      model: jevModel,
    },
    maxTokens: options.maxTokens ?? CHAT_GENERATE.MAX_TOKENS,
    timeoutMs: options.timeoutMs ?? CHAT_GENERATE.TIMEOUT_MS,
  };
  const dailyCap = options.dailyCap ?? CHAT_GENERATE.DAILY_CAP;
  const guests = options.guests ?? true;
  return createSupabaseHandler(
    CHAT_GENERATE.FUNCTION,
    ChatGenerateRequestSchema,
    async (data, ctx): Promise<ChatGenerateResult | Response> => {
      const { data: rows, error } = await ctx
        .supabaseCaller()
        .from(CHAT_RELEASES_TABLE)
        .select(RELEASE_COLUMNS)
        .eq('tenant_id', data.bot)
        .eq('version', data.version)
        .eq('language', data.language);
      if (error) throw new Error(`${CHAT_GENERATE.FUNCTION}: release read failed: ${error.message}`);
      const release = pickChatRelease((rows ?? []) as unknown as ChatRelease[]);
      if (!release) return failure(404, { code: 'release', retryable: false });
      const node = release.tree.nodes[data.nodeId];
      if (node?.kind !== 'generate') return failure(400, { code: 'step', retryable: false });
      const step = await renderChatGenerateStep(release, node, options.app);
      const day = await checkRateLimitWithPostgres(
        ctx.supabaseAdmin,
        rateLimitKey(CHAT_GENERATE.DAILY_KEY, ctx.caller),
        dailyCap
      );
      if (!day.allowed) return failure(429, { code: 'daily_cap', retryable: false });
      try {
        return await generateChatReply(deps, { ...step, text: data.text, language: data.language });
      } catch (error) {
        const classified = classifyAIError(error);
        console.error(`[${CHAT_GENERATE.FUNCTION}] reply failed`, {
          code: classified.code,
          message: error instanceof Error ? error.message : String(error),
        });
        return failure(mapClassifiedToHTTP(classified.code), {
          code: classified.code,
          retryable: classified.retryable,
          ...(classified.retryAfterMs !== undefined ? { retryAfterMs: classified.retryAfterMs } : {}),
        });
      }
    },
    guests ? 'guest' : 'user',
    undefined,
    {
      rateLimit: options.rateLimit ?? CHAT_GENERATE.RATE_LIMIT,
      ...(guests
        ? { guests: { rateLimit: options.guestRateLimit ?? CHAT_GENERATE.GUEST_RATE_LIMIT } }
        : {}),
    }
  );
}
