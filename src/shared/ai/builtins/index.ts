// packages/functions/src/shared/ai/builtins/index.ts

/**
 * @fileoverview The built-in capabilities of `@donotdev/ai` (all opt-in)
 * @description An app lists the built-ins it wants in `defineAI({ capabilities })`, each with
 * what only the app can give (its content, lookups, recipients, its `when`). They have the same
 * shape as the app's own capabilities and go through the same door (`runCapability`). Provider
 * free: no Supabase, Firebase or Postgres type; state goes through `AIStores`.
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import {
  approvals,
  botSettings,
  botSettingsPublish,
  botSettingsSave,
  conversation,
  conversations,
  faqEntries,
  faqEntryDelete,
  faqEntrySave,
  reports,
  stats,
} from './admin.js';
import { answer } from './answer.js';
import { bug } from './bug.js';
import { contact } from './contact.js';
import { faq } from './faq.js';
import { faqSync } from './faqSync.js';
import { history } from './history.js';
import { orders } from './orders.js';
import { problem } from './problem.js';
import { rate } from './rate.js';
import { goodbye, greeting, joke, thanks } from './reply.js';
import { reportReply } from './reportReply.js';
import { search } from './search.js';
import { approve, refuse, taskStatus } from './tasks.js';

/**
 * Every built-in capability factory, by name.
 *
 * @example
 * ```typescript
 * defineAI({ bot: 'shop', capabilities: [builtins.greeting(), builtins.faq(),
 *   builtins.contact({ channel: 'mailto' }), builtins.approve({ when: { fact: 'can:admin', op: 'truthy' } })], ... });
 * ```
 */
export const builtins = {
  greeting,
  goodbye,
  thanks,
  joke,
  faq,
  faqSync,
  answer,
  search,
  orders,
  contact,
  problem,
  bug,
  taskStatus,
  approve,
  refuse,
  rate,
  history,
  reportReply,
  reports,
  approvals,
  conversations,
  conversation,
  stats,
  faqEntries,
  faqEntrySave,
  faqEntryDelete,
  botSettings,
  botSettingsSave,
  botSettingsPublish,
} as const;

export { BotSettingsSchema } from './admin.js';

export type { AnswerLLM, AnswerLLMRequest, AnswerOptions, Passage } from './answer.js';
export type { BugOptions } from './bug.js';
export type { ContactOptions } from './contact.js';
export type { FaqEntryInput, FaqSyncOptions } from './faqSync.js';
export type { OrdersOptions } from './orders.js';
export type { ProblemChoice, ProblemOptions } from './problem.js';
export type { ReplyOptions } from './reply.js';
export type { ReportAddresses, ReportMail, ReportReplyOptions } from './reportReply.js';
export type { SearchGroup, SearchItem, SearchOptions, SearchSource } from './search.js';
