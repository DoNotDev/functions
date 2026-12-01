// packages/functions/src/supabase/ai/createChatRouteFunction.ts

/**
 * @fileoverview Chatbot typed-text router - Supabase Edge Function factory
 * @description The framework's `chatbot-route` function (`CHAT_ROUTE.FUNCTION`): a signed-in
 * visitor's typed text and the current candidates in, the chosen candidate id (or null) and the
 * Jev cost out. The model is the app's (`AIAppConfig.jev.model`), the key the Jev secret
 * (`JEV.API_KEY_ENV`, read per call).
 *
 * @version 0.1.0
 * @since 0.3.3
 * @author AMBROISE PARK Consulting
 */

import { CHAT_ROUTE, JEV } from '@donotdev/core/server';
import type { AIAppConfig } from '@donotdev/core/server';

import { ChatRouteRequestSchema, routeChatText } from '../../shared/ai/chatRoute.js';
import type { ChatRouteJev } from '../../shared/ai/chatRoute.js';
import { getDenoEnv } from '../../shared/denoEnv.js';
import { callJev } from '../../shared/ai/jev.js';
import { createSupabaseHandler } from '../baseFunction.js';

/** Options of {@link createChatRouteFunction}. */
export interface ChatRouteFunctionOptions {
  /** The app's AI configuration (`app.ts`); `jev.model` is required. */
  ai: AIAppConfig;
  /** Jev client, injectable for tests. Default `callJev`. */
  call?: ChatRouteJev['call'];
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
 * Create the bot's typed-text router (Supabase Edge Function). Signed-in callers only (the
 * handler verifies the session; anonymous sign-ins count), rate-limited like every framework
 * handler, body validated (`ChatRouteRequestSchema`: text and candidates within `CHAT_ROUTE`
 * limits, unique ids, `none` reserved).
 *
 * @param options - The app's AI config (`ai.jev.model`)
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
  return createSupabaseHandler(
    CHAT_ROUTE.FUNCTION,
    ChatRouteRequestSchema,
    async (data) => routeChatText(jev, data),
    'user'
  );
}
