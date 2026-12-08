// packages/functions/src/supabase/ai/createChatKnowledgeFunction.ts

/**
 * @fileoverview The app's knowledge feeder (framework function `chatbot-knowledge`)
 * @description Stores the knowledge entries the app gives (its locale files, its database) for
 * one bot (owner 2026-12-08): `entries(ctx)` returns the app's whole set, the sync writes what
 * changed (hash diff), leaves the rest and deletes the app's rows whose key vanished
 * (`syncChatKnowledge`, service role, `source` `CHAT_KNOWLEDGE.SOURCE_APP`). Admins only: the
 * chatbot admin's « Refresh knowledge ».
 *
 * @version 0.1.0
 * @since 0.3.3
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import { CHAT_KNOWLEDGE } from '@donotdev/core/server';
import type { ChatKnowledgeInput, ChatKnowledgeRefreshResult } from '@donotdev/core/server';

import { syncChatKnowledge } from '../../shared/ai/chatKnowledge.js';
import { createSupabaseHandler } from '../baseFunction.js';
import type { SupabaseHandlerContext } from '../baseFunction.js';

/** Options of {@link createChatKnowledgeFunction}. */
export interface ChatKnowledgeFunctionOptions {
  /** The bot (tenant id) the entries are for. */
  bot: string;
  /** The app's entries, all of them (a missing key is deleted). */
  entries: (ctx: SupabaseHandlerContext) => Promise<readonly ChatKnowledgeInput[]>;
  /** Time of a run, injectable for tests. Default `new Date()`. */
  now?: () => Date;
}

/**
 * Creates the app's feeder (`CHAT_KNOWLEDGE.FEED_FUNCTION`): no body, admins only; returns the
 * rows written, unchanged and deleted.
 *
 * @param options - The bot, the app's entries
 * @returns Supabase Edge Function handler
 */
export function createChatKnowledgeFunction(options: ChatKnowledgeFunctionOptions) {
  const now = options.now ?? (() => new Date());
  return createSupabaseHandler(
    CHAT_KNOWLEDGE.FEED_FUNCTION,
    v.object({}),
    async (_data, ctx): Promise<ChatKnowledgeRefreshResult> => {
      const entries = await options.entries(ctx);
      return syncChatKnowledge(
        ctx.supabaseAdmin,
        options.bot,
        'app',
        entries.map((entry) => ({ ...entry, source: CHAT_KNOWLEDGE.SOURCE_APP })),
        now()
      );
    },
    'admin'
  );
}
