// packages/functions/src/shared/ai/admin/bot.ts

/**
 * @fileoverview The bot as the code and the settings make it: default texts, faq entries, buttons
 * @description What the admin function's operations read alike (`./operations.ts`: the publish
 * check, `botTexts`, `botScript`): the default text layers
 * (framework, the app's `messages`, the code descriptions), every faq entry a button may open
 * (the app's live ones and the stored ones), and where a button may lead. Provider free.
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import { FAQ_CAPABILITY } from '@donotdev/core/server';
import type { Action, BotSettings, BrokenTarget, EntryFeeder, KeysetCursor } from '@donotdev/core/server';

import { tableOf } from '../capabilities/define.js';
import type { AIAdminContext } from '../capabilities/define.js';
import { PAGE_MAX } from '../capabilities/paging.js';
import { AI_TEXT_FALLBACK, textKeyBase } from '../capabilities/translate.js';
import type { Messages } from '../capabilities/translate.js';
import { isFaqBuiltin, liveFaqEntries } from '../builtins/faq.js';

/**
 * A record's own entry, never one of `Object.prototype`'s (keys and languages come from the editor).
 *
 * @param record - The record
 * @param key - The key
 * @returns The entry, or undefined
 */
export function own<T>(record: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return record !== undefined && Object.hasOwn(record, key) ? record[key] : undefined;
}

/** The default texts the admin reads: the framework's and the app's per language, and the code's descriptions. */
export interface TextDefaults {
  /** The languages shown: the fallback, then every language the app or an override holds, sorted. */
  languages: readonly string[];
  /** The default text of a key in one language (framework < app), or null. */
  value(key: string, language: string): string | null;
  /** A capability's code `description`, read when no layer has `capability.<name>.description`. */
  code: ReadonlyMap<string, string>;
  /** Every key the defaults define. */
  keys: ReadonlySet<string>;
  /** Their bases (`textKeyBase`): an override is known when its base is. */
  bases: ReadonlySet<string>;
}

/**
 * The default texts: framework (the fallback language's, complete, and each shown language's),
 * the app's `messages` in every language, the code descriptions of the app's capabilities.
 *
 * @param ctx - The caller's context (the app's AI, the framework texts)
 * @param settings - The settings layers whose overriding languages are shown
 * @param asked - Languages a read asks for (shown too)
 * @returns The defaults
 */
export function textDefaults<P>(
  ctx: Pick<AIAdminContext<P>, 'ai' | 'frameworkTexts'>,
  settings: readonly BotSettings[],
  asked: readonly (string | undefined)[] = []
): TextDefaults {
  const app = ctx.ai.definition.messages ?? {};
  const others = new Set([
    ...Object.keys(app),
    ...settings.flatMap((layer) => Object.keys(layer.texts)),
    ...asked.filter((language): language is string => language !== undefined),
  ]);
  others.delete(AI_TEXT_FALLBACK);
  const languages = [AI_TEXT_FALLBACK, ...[...others].sort()];
  const framework = new Map<string, Messages>(
    languages.map((language) => [language, ctx.frameworkTexts(language) ?? {}])
  );
  const code = new Map<string, string>();
  for (const cap of ctx.ai.capabilities)
    if (cap.spec.description) code.set(`capability.${cap.name}.description`, cap.spec.description);
  const keys = new Set<string>(code.keys());
  for (const texts of [...framework.values(), ...Object.values(app)])
    for (const key of Object.keys(texts)) keys.add(key);
  return {
    languages,
    value: (key, language) =>
      own(own(app, language), key) ?? own(framework.get(language), key) ?? null,
    code,
    keys,
    bases: new Set([...keys].map(textKeyBase)),
  };
}

/** A faq entry a button may open: the app's live ones, then the stored ones a live one does not hide. */
export interface ScriptEntry {
  language: string;
  key: string;
  question: string;
  answer: string;
  permission: string | null;
  feeder: EntryFeeder;
  actions: readonly Action[];
}

/** Every faq entry, every language: the app's live ones and the stored ones (every page). */
async function scriptEntries<P>(
  ctx: Pick<AIAdminContext<P>, 'ai' | 'platform' | 'stores'>
): Promise<ScriptEntry[]> {
  const live = await liveFaqEntries(ctx.ai, ctx.platform);
  const id = (e: { language: string; key: string }) => `${e.language}\u0000${e.key}`;
  const liveIds = new Set(live.map(id));
  const entries: ScriptEntry[] = live.map((e) => ({
    language: e.language,
    key: e.key,
    question: e.question,
    answer: e.answer,
    permission: e.permission ?? null,
    feeder: 'app' as const,
    actions: e.actions ?? [],
  }));
  let after: KeysetCursor | null = null;
  for (;;) {
    const page = await ctx.stores.faq.list({ language: null, key: null }, { limit: PAGE_MAX, after });
    for (const row of page)
      if (!liveIds.has(id(row)))
        entries.push({
          language: row.language,
          key: row.key,
          question: row.question,
          answer: row.answer,
          permission: row.permission,
          feeder: row.feeder,
          actions: row.actions,
        });
    const last = page.at(-1);
    if (page.length < PAGE_MAX || last === undefined) return entries;
    after = { id: last.key, orderBy: { language: last.language } };
  }
}

/**
 * The faq entry a button opens (`arguments.entry`), or null.
 *
 * @param action - The button
 * @returns The entry key, or null
 */
export function entryOf(action: Action): string | null {
  const entry = action.arguments?.entry;
  return typeof entry === 'string' ? entry : null;
}

/**
 * Where buttons may lead: the app's capabilities the chat offers (an `api` one never is; an
 * entity verb on a table it offers in the chat, `arguments.table`) and, when the app lists the
 * `faq` built-in, its entries (live or stored, any language). `broken` says why a button leads
 * nowhere.
 *
 * @param ctx - The caller's context (the app's AI, the platform, the stores)
 * @returns The entries and the check of one button
 */
export async function buttonTargets<P>(
  ctx: Pick<AIAdminContext<P>, 'ai' | 'platform' | 'stores'>
): Promise<{
  entries: readonly ScriptEntry[];
  broken: (action: Action) => BrokenTarget | null;
}> {
  const faqBuiltin = isFaqBuiltin(ctx.ai);
  const entries = faqBuiltin ? await scriptEntries(ctx) : [];
  const keys = new Set(entries.map((entry) => entry.key));
  return {
    entries,
    broken: (action) => {
      const target = ctx.ai.get(action.name);
      if (!target) return 'capability';
      if (target.api) return 'api';
      // an entity verb's button names one of its tables the chat offers (`arguments.table`)
      if (target.spec.tables) {
        const table = tableOf(target, action.arguments);
        return table !== undefined && target.spec.tables[table]!.chat ? null : 'capability';
      }
      if (!faqBuiltin || action.name !== FAQ_CAPABILITY) return null;
      const entry = entryOf(action);
      return entry !== null && keys.has(entry) ? null : 'entry';
    },
  };
}
