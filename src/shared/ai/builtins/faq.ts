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
 * Found: the answer, and the entry's actions (other entries, capabilities), which the server
 * filters by their targets' `when`. A `path` (`faq({ paths })`) leads a visitor through a few
 * entries to one goal: each of its answers ends on the goal and the path's questions this
 * conversation has not had answered yet (read from the context's turns), so a buttons-only
 * visitor always has a next step and never sees a question twice. Not found: completes with `capability.faq.none`
 * and offers contact. Read-only. Rate limits: a button press costs the cheap limit of `faq`; a typed
 * question also counts against the caller's `route` limit (`ctx.limitTyped`) before its Jev call.
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import { AI_FAQ, AI_LIMITS, AI_ROUTE, FAQ_CAPABILITY } from '@donotdev/core/server';
import type { Action, JevRequest, When } from '@donotdev/core/server';

import { defineCapability } from '../capabilities/define.js';
import type { AIView, Capability, CapabilityContext } from '../capabilities/define.js';
import { faqReadable } from '../capabilities/stores.js';
import type { FaqEntry } from '../capabilities/stores.js';
import { offerContact, READ_ONLY } from './common.js';
import { FaqEntryInputSchema } from './faqSync.js';
import type { FaqEntryInput } from './faqSync.js';

/** The app's live entries, all of them (`faq({ entries })`). */
export type FaqEntriesFeeder<P> = (platform: P) => Promise<readonly FaqEntryInput[]>;

/**
 * A few entries leading to one action (`faq({ paths })`). The answer of an entry in `from` or in
 * `questions` ends on `goal`, then the questions not answered yet in this conversation, then the
 * entry's own actions; every button is still filtered by its target's `when` (the goal goes once
 * the visitor did it, a sign-up's `when` being guests only).
 */
export interface FaqPath {
  /** Entries that open the path (« Yes, I work in beauty »): their answers end like the questions'. */
  from?: readonly string[];
  /** The path's questions, in order: a faq entry key and its button's title (a text key). */
  questions: readonly { entry: string; title: string }[];
  /** The action the path leads to (open the sign-up). */
  goal: Action;
}

/** A live entry once checked (`FaqEntryInputSchema`). */
export type FaqLiveEntry = v.InferOutput<typeof FaqEntryInputSchema>;

/** The `faq` built-in as `faq()` returns it: the capability and its live entries feeder (null: none). */
interface FaqBuiltin<P> extends Capability<P> {
  readonly entries: FaqEntriesFeeder<P> | null;
}

/** Every capability `faq()` returned: an app capability merely named `faq` is not one. */
const faqBuiltins = new WeakSet<object>();

/** The app's `faq` capability when it is the built-in. */
function faqBuiltinOf<P>(ai: AIView<P>): FaqBuiltin<P> | undefined {
  const cap = ai.get(FAQ_CAPABILITY);
  return cap !== undefined && isFaqBuiltinCapability(cap) ? cap : undefined;
}

/** Whether `cap` is one `faq()` returned (registered there, with its feeder). */
function isFaqBuiltinCapability<P>(cap: Capability<P>): cap is FaqBuiltin<P> {
  return faqBuiltins.has(cap);
}

/**
 * Whether the app's `faq` capability is this built-in (its buttons open an entry by `entry`).
 *
 * @param ai - The app's AI
 * @returns True when the app lists `builtins.faq()`
 */
export function isFaqBuiltin<P>(ai: AIView<P>): boolean {
  return faqBuiltinOf(ai) !== undefined;
}

/** The app's live entries, every language, checked: an invalid entry or two of one (language, key) fail loud. */
async function checkedEntries<P>(entries: FaqEntriesFeeder<P>, platform: P): Promise<FaqLiveEntry[]> {
  const seen = new Set<string>();
  const checked: FaqLiveEntry[] = [];
  for (const raw of await entries(platform)) {
    const parsed = v.safeParse(FaqEntryInputSchema, raw);
    if (!parsed.success)
      throw new Error(`faq: entry "${raw.key}" (${raw.language}) is invalid: ${parsed.issues[0]?.message}`);
    const entry = parsed.output;
    const id = `${entry.language}\u0000${entry.key}`;
    if (seen.has(id)) throw new Error(`faq: two entries "${entry.key}" (${entry.language})`);
    seen.add(id);
    checked.push(entry);
  }
  return checked;
}

/**
 * The app's live faq entries (`faq({ entries })` of the app's `faq` capability), every language,
 * checked like a `faq` call checks them; none when the app has no `faq` capability or no live
 * entries. What the admin function checks buttons against (with the stored entries).
 *
 * @param ai - The app's AI
 * @param platform - The adapter's request context (passed to the feeder)
 * @returns The live entries
 */
export async function liveFaqEntries<P>(ai: AIView<P>, platform: P): Promise<FaqLiveEntry[]> {
  const entries = faqBuiltinOf(ai)?.entries;
  return entries ? checkedEntries(entries, platform) : [];
}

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
  const live: FaqEntry[] = [];
  const liveKeys = new Set<string>();
  for (const entry of await checkedEntries(entries, ctx.platform)) {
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

/** An answer, and the entry it answers (the conversation's turns keep it: a path reads it back). */
const FaqOutputSchema = v.object({ text: v.string(), entry: v.optional(v.string()) });

/** The entries this conversation had answered (its last `AI_LIMITS.CONVERSATION_RESUME_MAX` turns). */
async function answeredEntries<P>(ctx: CapabilityContext<P>): Promise<Set<string>> {
  const answered = new Set<string>();
  for (const turn of await ctx.stores.turns.recent(ctx.contextId, AI_LIMITS.CONVERSATION_RESUME_MAX)) {
    if (turn.capability !== FAQ_CAPABILITY || !('structuredContent' in turn.message)) continue;
    const entry = (turn.message.structuredContent as { entry?: unknown } | undefined)?.entry;
    if (typeof entry === 'string') answered.add(entry);
  }
  return answered;
}

/** An entry's buttons: on a path, the goal and the questions not answered yet before its own. */
async function actionsOf<P>(
  ctx: CapabilityContext<P>,
  entry: FaqEntry,
  paths: readonly FaqPath[]
): Promise<readonly Action[]> {
  const path = paths.find(
    (t) => t.from?.includes(entry.key) || t.questions.some((q) => q.entry === entry.key)
  );
  if (!path) return entry.actions;
  const answered = await answeredEntries(ctx);
  answered.add(entry.key);
  return [
    path.goal,
    ...path.questions
      .filter((q) => !answered.has(q.entry))
      .map((q) => ({ name: FAQ_CAPABILITY, arguments: { entry: q.entry }, title: q.title })),
    ...entry.actions,
  ];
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
 * @param o - Its `when` (absent: everyone), the app's live `entries` (called on every call) and
 *   its `paths` (see {@link FaqPath})
 * @returns The capability
 *
 * @example
 * ```typescript
 * defineAI({ capabilities: [builtins.faq({ entries: async () => faqEntries }), builtins.contact({ channel: 'mailto' })],
 *   welcome: [{ id: 'all', text: 'welcome', actions: [{ name: FAQ_CAPABILITY, arguments: { entry: 'delivery' } }] }], ... });
 * ```
 */
export function faq<P = unknown>(
  o: { when?: When; entries?: FaqEntriesFeeder<P>; paths?: readonly FaqPath[] } = {}
): Capability<P> {
  const capability: Capability<P> = defineCapability({
    framework: true,
    name: FAQ_CAPABILITY,
    when: o.when,
    inputSchema: v.object({
      entry: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(AI_FAQ.KEY_MAX))),
      question: v.optional(
        v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(AI_LIMITS.TEXT_MAX))
      ),
    }),
    outputSchema: FaqOutputSchema,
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
        structuredContent: { text: entry.answer, entry: entry.key },
        actions: await actionsOf(ctx, entry, o.paths ?? []),
      };
    },
  });
  const builtin: FaqBuiltin<P> = { ...capability, entries: o.entries ?? null };
  faqBuiltins.add(builtin);
  return builtin;
}
