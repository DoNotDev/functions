// packages/functions/src/shared/ai/capabilities/translate.ts

/**
 * @fileoverview Server-side texts of the AI capabilities, in the request language
 * @description Every text a capability shows (titles, prompts, replies, router outcomes) is
 * rendered on the server, so every adapter (widget, agent, MCP) gets the same words. Three
 * layers, last wins: the framework's `capability.*` texts (`@donotdev/core/locales/lazy/ai_<lang>.json`),
 * the app's `messages`, the editor's published overrides. Languages are tried most specific
 * first (`fr-CA`, `fr`, then the fallback language): a text in the visitor's language always
 * beats an override in the fallback language. i18next renders them (interpolation `{{name}}`,
 * plurals `_one` / `_other` with `count`).
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import { createTextTranslator } from '@donotdev/core/server';

/** The language whose framework texts are complete: the last one tried. */
export const AI_TEXT_FALLBACK = 'en';

/** Flat texts: dotted key (`capability.problem.title`) → text. */
export type Messages = Readonly<Record<string, string>>;

/** Texts per language code. */
export type MessagesByLanguage = Readonly<Record<string, Messages>>;

/** Interpolation values of a text (`{{name}}`; `count` picks a plural). */
export type TextParams = Readonly<Record<string, unknown>>;

/** The texts of one request, resolved through the layers. */
export interface Texts {
  /** The request language (as asked). */
  readonly language: string;
  /**
   * The text of a key. Throws when no layer of any tried language has it: a missing framework or
   * app text is a bug to see, never a key shown to a visitor.
   */
  t(key: string, params?: TextParams): string;
  /** The text of a key, or undefined (optional texts: a field's description, an option's title). */
  find(key: string, params?: TextParams): string | undefined;
}

/** Where the layers of one language come from. */
export interface TextSources {
  /** The framework's texts of a language, flat (see {@link flattenMessages}); undefined when not shipped. */
  framework: (language: string) => Messages | undefined;
  /** The app's `messages` (`AIDefinition.messages`). */
  app?: MessagesByLanguage;
  /** The editor's published overrides (`BotSettings.texts`). */
  overrides?: MessagesByLanguage;
}

/**
 * Flattens an i18n JSON tree into dotted keys (`{ capability: { faq: { title } } }` →
 * `capability.faq.title`). Non-string leaves are ignored.
 *
 * @param tree - A parsed locale file (or a subtree)
 * @param prefix - Key prefix of the subtree
 * @returns Flat texts
 */
export function flattenMessages(tree: unknown, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof tree !== 'object' || tree === null) return out;
  for (const [key, value] of Object.entries(tree)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'string') out[path] = value;
    else Object.assign(out, flattenMessages(value, path));
  }
  return out;
}

/** i18next's plural suffixes (cardinal and ordinal): `key_one`, `key_ordinal_few`. */
const PLURAL_SUFFIX = /_(?:ordinal_)?(?:zero|one|two|few|many|other)$/;

/**
 * The key a text is looked up by, without its plural suffix: i18next resolves `t(key, { count })`
 * to `key_one`, `key_other`... in each language's own plural forms, so `key`, `key_one` and
 * `key_few` are one text (a language may need a form another lacks: Polish `_few`).
 *
 * @param key - A text key as a layer holds it
 * @returns The key without its plural suffix
 */
export function textKeyBase(key: string): string {
  return key.replace(PLURAL_SUFFIX, '');
}

function languageChain(language: string, fallback: string): string[] {
  const base = language.split('-')[0] ?? language;
  return [...new Set([language, base, fallback])];
}

/**
 * The texts of one request: i18next (core's `createTextTranslator`: interpolation, plurals) over,
 * for each language of the chain (asked, its base, the fallback), the framework's texts under the
 * app's messages under the editor's overrides. A text in the visitor's language beats an override
 * in the fallback language.
 *
 * @param language - The request language
 * @param fallback - The language whose texts are complete (the framework ships `en`)
 * @param sources - The layers
 * @returns The request's texts
 *
 * @example
 * ```typescript
 * const texts = await createTexts('fr', 'en', { framework: (l) => frameworkTexts[l], app: { fr: { 'capability.bug.title': 'Un bug ?' } } });
 * texts.t('capability.bug.title'); // 'Un bug ?'
 * ```
 */
export async function createTexts(
  language: string,
  fallback: string,
  sources: TextSources
): Promise<Texts> {
  const [asked, ...fallbacks] = languageChain(language, fallback);
  const resources: Record<string, Messages> = {};
  for (const lang of [asked!, ...fallbacks])
    resources[lang] = {
      ...sources.framework(lang),
      ...sources.app?.[lang],
      ...sources.overrides?.[lang],
    };
  const { t, exists } = await createTextTranslator(asked!, fallbacks, resources);
  return {
    language,
    t: (key, params) => t(key, params),
    find: (key, params) => (exists(key, params) ? t(key, params) : undefined),
  };
}
