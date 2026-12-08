// packages/functions/src/supabase/ai/createChatClaimFunction.ts

/**
 * @fileoverview Chatbot sign-in claim - Supabase Edge Function factory
 * @description The framework's `chatbot-claim` function (`CHAT_CLAIM.FUNCTION`): a visitor who
 * signs in keeps the guest conversation open in their tab. Signed-in callers only, rate limited
 * per account (the framework default). The body names the conversation the tab holds (its id is
 * the proof: a random UUID that never left that tab); the account is the verified caller's,
 * never one from the body. It runs the turns entity's SQL function (`CHAT_CLAIM.SQL_FUNCTION`,
 * `SECURITY DEFINER`, executable by `service_role` only, shipped in `chatbotTurnEntity.sql`),
 * which sets the account on that conversation's guest turns, or refuses when one of its turns
 * belongs to another account.
 *
 * @version 0.1.0
 * @since 0.3.9
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import { CHAT_CLAIM } from '@donotdev/core/server';
import type { ChatClaimRequest, ChatClaimResult } from '@donotdev/core/server';

import { createSupabaseHandler } from '../baseFunction.js';

/** Body of the claim function (`ChatClaimRequest`): the conversation id, a UUID. */
export const ChatClaimRequestSchema = v.object({
  conversationId: v.pipe(v.string(), v.uuid()),
});

/**
 * Create the bot's sign-in claim (Supabase Edge Function). Signed-in callers only (a call
 * without a session gets 401), rate limited per account (the framework default). Calls
 * `CHAT_CLAIM.SQL_FUNCTION` with the conversation id and the verified account: `{ claimed: true }`
 * once the conversation's guest turns are the account's, `{ claimed: false }` when one of its
 * turns belongs to another account (nothing changed). A database error fails the call (500,
 * logged by the bot, which then starts a new conversation). Needs the turns entity's SQL
 * (`dn generate sql` with `ai.chatbot` set) and the limiter's migration, like every framework
 * function.
 *
 * @returns `(req: Request) => Promise<Response>` handler for `Deno.serve`
 *
 * @example
 * ```typescript
 * // supabase/functions/chatbot-claim/index.ts
 * import { createChatClaimFunction } from '@donotdev/functions/supabase';
 *
 * Deno.serve(createChatClaimFunction());
 * ```
 */
export function createChatClaimFunction() {
  return createSupabaseHandler(
    CHAT_CLAIM.FUNCTION,
    ChatClaimRequestSchema,
    async (data: ChatClaimRequest, ctx): Promise<ChatClaimResult> => {
      const { data: claimed, error } = await ctx.supabaseAdmin.rpc(
        CHAT_CLAIM.SQL_FUNCTION,
        { p_conversation_id: data.conversationId, p_user_id: ctx.uid }
      );
      if (error) {
        throw new Error(`${CHAT_CLAIM.FUNCTION}: ${error.message}`);
      }
      if (typeof claimed !== 'boolean') {
        throw new Error(
          `${CHAT_CLAIM.FUNCTION}: ${CHAT_CLAIM.SQL_FUNCTION} returned ${JSON.stringify(claimed)}, not a boolean`
        );
      }
      return { claimed };
    },
    'user'
  );
}
