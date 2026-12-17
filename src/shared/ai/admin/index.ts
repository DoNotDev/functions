// packages/functions/src/shared/ai/admin/index.ts

/**
 * @fileoverview The admin function of the bot, provider free
 * @description The bot's management that is not a plain row edit of the `ai_*` entities:
 * publish, restore, approve / refuse, report reply, unanswered handled, stats, capabilities
 * (`aiAdminOperations`), run by `runAIAdmin` behind an adapter that lets the app's admins in
 * (`createAIAdminFunction` for Supabase). Not capabilities: never listed, routed or exposed to
 * agents.
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

export { aiAdminOperations } from './operations.js';
export type {
  AIAdminOperation,
  AIAdminOperations,
  AIAdminOptions,
  AIFaqSyncOptions,
  AIReportReplyOptions,
} from './operations.js';
export { runAIAdmin } from './run.js';
export type { AIAdminRequest } from './run.js';
export { BotSettingsSchema, ChatTurnMessageSchema } from './schemas.js';
