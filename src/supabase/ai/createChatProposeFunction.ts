// packages/functions/src/supabase/ai/createChatProposeFunction.ts

/**
 * @fileoverview Chatbot scored proposals - Supabase Edge Function factory
 * @description The framework's `chatbot-propose` function (`CHAT_PROPOSE.FUNCTION`): a visitor's
 * (guest or signed-in) texts, a source name, a cut and a max in; the best-fitting items of that app source,
 * the best group and the Jev cost out. The model is the app's (`AIAppConfig.jev.model`), the key
 * the Jev secret (`JEV.API_KEY_ENV`, read per call).
 *
 * @version 0.1.0
 * @since 0.3.3
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import { CHAT_PROPOSE, JEV } from '@donotdev/core/server';
import type {
  AIAppConfig,
  ChatProposeRequest,
  ChatProposeSource,
} from '@donotdev/core/server';

import {
  ChatProposeRefusedError,
  ChatProposeRequestSchema,
  proposeChatItems,
} from '../../shared/ai/chatPropose.js';
import type { ChatProposeJev } from '../../shared/ai/chatPropose.js';
import { getDenoEnv } from '../../shared/denoEnv.js';
import { callJev, JevError } from '../../shared/ai/jev.js';
import { createSupabaseHandler } from '../baseFunction.js';

/** Options of {@link createChatProposeFunction}. */
export interface ChatProposeFunctionOptions {
  /** The app's AI configuration (`app.ts`); `jev.model` is required. */
  ai: AIAppConfig;
  /** The app's item sources by name (`ChatProposeRequest.source`, the tree's `propose.source`). */
  sources: Readonly<Record<string, ChatProposeSource>>;
  /** Jev client, injectable for tests. Default `callJev`. */
  call?: ChatProposeJev['call'];
  /**
   * Whether guests (callers with no user session) may call the function. Default `true`: they
   * are limited per client IP (`CHAT_PROPOSE.GUEST_RATE_LIMIT`) and a source sees them as
   * `userId` null (it may refuse them); the tree decides who reaches a `propose` step. `false`:
   * signed-in callers only (anonymous sign-ins count), a call without a session gets 401.
   */
  guests?: boolean;
}

/** The Jev key, read per call: a missing secret fails that call, never the cold start. */
function jevApiKey(): string {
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
 * The handler's body: the result, or the source's refusal as HTTP 403 `{ error: code }`. A failed
 * Jev call is logged (status, detail, retry-after: the client already redacted the key) and fails
 * the request; the step runs its `onError`.
 *
 * @param jev - Jev client, key and model
 * @param sources - The app's sources
 * @param request - Validated request (known source)
 * @param userId - The signed-in caller's id, null for a guest
 * @returns The proposals result, or a 403 response
 */
export async function chatProposeOrRefusal(
  jev: ChatProposeJev,
  sources: Readonly<Record<string, ChatProposeSource>>,
  request: ChatProposeRequest,
  userId: string | null
) {
  const source = sources[request.source];
  if (!source) throw new Error(`Unknown proposal source "${request.source}"`);
  try {
    return await proposeChatItems(jev, source, request, { userId });
  } catch (error) {
    if (error instanceof ChatProposeRefusedError) {
      return new Response(JSON.stringify({ error: error.code }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (error instanceof JevError) {
      console.error(`[${CHAT_PROPOSE.FUNCTION}] Jev call failed`, {
        source: request.source,
        status: error.status,
        detail: error.detail,
        retryAfterSeconds: error.retryAfterSeconds,
      });
    }
    throw error;
  }
}

/**
 * Create the bot's proposals function (Supabase Edge Function). Guests and signed-in callers by
 * default: a guest (no user session) is limited per client IP (`CHAT_PROPOSE.GUEST_RATE_LIMIT`, 5
 * a minute) and reaches the sources as `userId` null, a signed-in caller per account (the framework
 * default); `guests: false` keeps it to signed-in callers (anonymous sign-ins count). Body
 * validated (`ChatProposeRequestSchema`: texts, cut and max within `CHAT_PROPOSE` limits) and its
 * `source` one of `sources` (else 400). A source refusing the caller
 * (`ChatProposeRefusedError`) answers 403 `{ error: code }`.
 *
 * @param options - The app's AI config (`ai.jev.model`), item sources, guest access (`guests`,
 *   default true)
 * @returns `(req: Request) => Promise<Response>` handler for `Deno.serve`
 * @throws {Error} When `ai.jev` is missing or `sources` is empty (at creation: fail loud)
 *
 * @example
 * ```typescript
 * // supabase/functions/chatbot-propose/index.ts
 * import { createChatProposeFunction } from '@donotdev/functions/supabase';
 * import { AI_CONFIG } from '../../../src/config/app.ts';
 * import { productsSource } from '../_shared/products.ts';
 *
 * Deno.serve(createChatProposeFunction({ ai: AI_CONFIG, sources: { products: productsSource } }));
 * // signed-in visitors only: add `guests: false`
 * // secret: TYPESAFE_API_KEY
 * ```
 */
export function createChatProposeFunction(options: ChatProposeFunctionOptions) {
  const model = options.ai.jev?.model;
  if (!model) {
    throw new Error(
      `${CHAT_PROPOSE.FUNCTION}: the app's AI config has no Jev model (AIAppConfig.jev.model)`
    );
  }
  const { sources } = options;
  if (Object.keys(sources).length === 0) {
    throw new Error(`${CHAT_PROPOSE.FUNCTION}: no proposal source`);
  }
  const jev: ChatProposeJev = {
    call: options.call ?? callJev,
    apiKey: jevApiKey,
    model,
  };
  const schema = v.pipe(
    ChatProposeRequestSchema,
    v.check(
      (request) => Object.hasOwn(sources, request.source),
      'unknown proposal source'
    )
  );
  const guests = options.guests ?? true;
  return createSupabaseHandler(
    CHAT_PROPOSE.FUNCTION,
    schema,
    async (data, ctx) =>
      chatProposeOrRefusal(jev, sources, data, ctx.guest ? null : ctx.uid),
    guests ? 'guest' : 'user',
    undefined,
    guests
      ? { guests: { rateLimit: CHAT_PROPOSE.GUEST_RATE_LIMIT } }
      : undefined
  );
}
