// packages/functions/src/shared/ai/builtins/faq.ts

/**
 * @fileoverview The `faq` built-in: fixed entries, by button or matched from a typed question
 * @description The entries are the app's live ones (`entries`, called on every faq call and checked
 * with `FaqEntryInputSchema`: an invalid one fails the call, nothing is answered from invalid data)
 * plus the stored ones (the editor's, and the site's written by `faqSync`). On one (language, key)
 * the live entry wins, even for a caller who may not read it. Entries carry a `permission` (null:
 * everyone), filtered by `faqReadable` (live) and in the store (stored; SQL for Postgres): a caller
 * never reads an entry whose permission they do not hold (V2 section 3, content filtering). Two ways in, one rule:
 *   - a button (`entry`: the entry's key, from a welcome, scope or another entry's actions);
 *   - a typed question (`question`, filled with the routed message): ONE Jev `choice` over the
 *     questions of the entries this caller may read, plus « none »; the pick counts at or above
 *     `AI_ROUTE.MIN_CONFIDENCE`. No readable entry: no Jev call.
 * Found: the answer, and the entry's actions (other entries, capabilities: a guided tour), which
 * the server filters by their targets' `when`. Not found: completes with `capability.faq.none`
 * and offers contact. Read-only. Rate limits: a button press costs the cheap limit of `faq`; a typed
 * question also counts against the caller's `route` limit (`ctx.limitTyped`) before its Jev call.
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import { AI_FAQ, AI_LIMITS, AI_ROUTE } from '@donotdev/core/server';
import type { Action, JevRequest, When } from '@donotdev/core/server';

import { defineCapability } from '../capabilities/define.js';
import type { Capability, CapabilityContext } from '../capabilities/define.js';
import { faqReadable } from '../capabilities/stores.js';
import type { FaqEntry } from '../capabilities/stores.js';
import { offerContact, READ_ONLY, TextOutputSchema } from './common.js';
import { FaqEntryInputSchema } from './faqSync.js';
import type { FaqEntryInput } from './faqSync.js';

/** The app's live entries, all of them (`faq({ entries })`). */
export type FaqEntriesFeeder<P> = (platform: P) => Promise<readonly FaqEntryInput[]>;

/**
 * The entries the caller may read: the app's live ones (validated, one per (language, key)) then
 * the stored ones, a stored entry hidden by a live one of the same key. `key` narrows to one entry.
 */
async function readEntries<P>(
  ctx: CapabilityContext<P>,
  entries: FaqEntriesFeeder<P> | undefined,
  permissions: readonly string[],
  key?: string
): Promise<readonly FaqEntry[]> {
  const stored = await ctx.stores.faq.read(ctx.language, permissions, key);
  if (!entries) return stored;
  const seen = new Set<string>();
  const live: FaqEntry[] = [];
  const liveKeys = new Set<string>();
  for (const raw of await entries(ctx.platform)) {
    const parsed = v.safeParse(FaqEntryInputSchema, raw);
    if (!parsed.success)
      throw new Error(`faq: entry "${raw.key}" (${raw.language}) is invalid: ${parsed.issues[0]?.message}`);
    const entry = parsed.output;
    const id = `${entry.language}\u0000${entry.key}`;
    if (seen.has(id)) throw new Error(`faq: two entries "${entry.key}" (${entry.language})`);
    seen.add(id);
    if (entry.language !== ctx.language) continue;
    liveKeys.add(entry.key);
    if (!faqReadable(entry.permission ?? null, permissions)) continue;
    if (key !== undefined && entry.key !== key) continue;
    live.push({
      key: entry.key,
      question: entry.question,
      answer: entry.answer,
      actions: (entry.actions ?? []) as readonly Action[],
    });
  }
  return [...live, ...stored.filter((entry) => !liveKeys.has(entry.key))];
}

/** Jev's « none of these » answer. */
export const FAQ_NONE = 'none';

/** Jev option id of the entry at `index` (ids stay opaque to Jev). */
export const faqOptionId = (index: number) => `faq_${index}`;

/**
 * The Jev request: which entry's question the visitor's message asks, or « none ».
 *
 * @param model - Jev model
 * @param message - The visitor's typed question
 * @param entries - The entries the caller may read (at least one)
 * @returns The Jev request (question `faq`)
 */
export function buildFaqRequest(
  model: string,
  message: string,
  entries: readonly FaqEntry[]
): JevRequest {
  const criteria: Record<string, string> = {};
  entries.forEach((entry, index) => {
    criteria[faqOptionId(index)] = entry.question;
  });
  criteria[FAQ_NONE] = 'None of these questions: the message asks something else';
  return {
    model,
    state: message,
    questions: {
      faq: {
        type: 'choice',
        instructions: 'Which of these frequently asked questions does the visitor message ask?',
        criteria,
      },
    },
  };
}

/** The entry a typed question asks, among the caller's: null under the confidence floor or « none ». */
async function matchQuestion<P>(
  ctx: CapabilityContext<P>,
  feeder: FaqEntriesFeeder<P> | undefined,
  question: string,
  permissions: readonly string[]
): Promise<FaqEntry | null> {
  const entries = await readEntries(ctx, feeder, permissions);
  if (entries.length === 0) return null;
  await ctx.limitTyped();
  if (entries.length > AI_FAQ.ENTRIES_MAX)
    throw new Error(`faq: more than ${AI_FAQ.ENTRIES_MAX} entries in "${ctx.language}"`);
  const { response } = await ctx.jev.call(buildFaqRequest(ctx.jev.model, question, entries), {
    apiKey: ctx.jev.apiKey(),
  });
  const answer = response.answers.faq;
  if (answer?.type !== 'choice') throw new Error('Jev faq answer is missing or not a choice');
  if (answer.confidence < AI_ROUTE.MIN_CONFIDENCE) return null;
  return entries.find((_entry, i) => faqOptionId(i) === answer.choice) ?? null;
}

/**
 * The `faq` built-in (see the file header).
 *
 * @param o - Its `when` (absent: everyone) and the app's live `entries` (called on every call)
 * @returns The capability
 *
 * @example
 * ```typescript
 * defineAI({ capabilities: [builtins.faq({ entries: async () => faqEntries }), builtins.contact({ channel: 'mailto' })],
 *   welcome: [{ text: 'welcome', actions: [{ name: 'faq', arguments: { entry: 'delivery' } }] }], ... });
 * ```
 */
export function faq<P = unknown>(o: { when?: When; entries?: FaqEntriesFeeder<P> } = {}): Capability<P> {
  return defineCapability({
    name: 'faq',
    when: o.when,
    inputSchema: v.object({
      entry: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(AI_FAQ.KEY_MAX))),
      question: v.optional(
        v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(AI_LIMITS.TEXT_MAX))
      ),
    }),
    outputSchema: TextOutputSchema,
    annotations: READ_ONLY,
    fill: { question: 'message' },
    handler: async (input, ctx) => {
      const permissions = await ctx.permissions();
      const entry =
        input.entry !== undefined
          ? ((await readEntries(ctx, o.entries, permissions, input.entry))[0] ?? null)
          : input.question !== undefined
            ? await matchQuestion(ctx, o.entries, input.question, permissions)
            : null;
      if (!entry) return offerContact(ctx, 'capability.faq.none');
      return {
        resultType: 'complete',
        structuredContent: { text: entry.answer },
        actions: entry.actions,
      };
    },
  });
}
