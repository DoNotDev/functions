// packages/functions/src/shared/ai/builtins/index.ts

/**
 * @fileoverview The built-in capabilities of `@donotdev/ai` (all opt-in)
 * @description An app lists the built-ins it wants in `defineAI({ capabilities })`, each with
 * what only the app can give (its content, lookups, recipients, its `when`). They have the same
 * shape as the app's own capabilities (each marked `framework`: its `origin` in the console) and
 * go through the same door (`runCapability`): what the
 * bot and its API expose to end users with their rights. The admin manages the bot's capabilities
 * and reviews its use through the admin function (`shared/ai/admin`: publish, restore, approve /
 * refuse, report reply, the site's FAQ crawl, stats, capabilities, texts, script) and the generated CRUD of the `ai_*`
 * entities, never through a built-in (an admin capability would loop the access rights). Provider free: no
 * Supabase, Firebase or Postgres type; state goes through `AIStores`.
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import { answer } from './answer.js';
import { bug } from './bug.js';
import { contact } from './contact.js';
import { faq } from './faq.js';
import { history } from './history.js';
import { problem } from './problem.js';
import { rate } from './rate.js';
import { goodbye, greeting, joke, thanks } from './reply.js';

/**
 * Every built-in capability factory, by name.
 *
 * @example
 * ```typescript
 * defineAI({ bot: 'shop', capabilities: [builtins.greeting(), builtins.faq(),
 *   builtins.contact({ channel: 'mailto' })], ... });
 * ```
 */
export const builtins = {
  greeting,
  goodbye,
  thanks,
  joke,
  faq,
  answer,
  contact,
  problem,
  bug,
  rate,
  history,
} as const;

export type { AnswerLLM, AnswerLLMRequest, AnswerOptions, Passage } from './answer.js';
export type { BugOptions } from './bug.js';
export type { ContactOptions } from './contact.js';
export type { FaqPath } from './faq.js';
export type { FaqEntryInput } from './faqSync.js';
export { PROBLEM_REASONS } from './problem.js';
export type { ProblemChoice, ProblemOptions, ProblemReason } from './problem.js';
export type { ReplyOptions } from './reply.js';
export type { ReportAddresses, ReportMail } from './reportReply.js';
