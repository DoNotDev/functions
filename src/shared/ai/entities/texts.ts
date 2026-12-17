// packages/functions/src/shared/ai/entities/texts.ts

/**
 * @fileoverview The texts of the entity verbs on each table, from the entity's own labels
 * @description An entity's words (its name, plural, field labels, option labels) are keys of its
 * i18n namespace (`entity.namespace`, `entity-<name>` by default: `name`, `namePlural`, a field's
 * `label` such as `fields.price`, an option's `label`); a base field's label names its namespace
 * (`crud:fields.status`). The app ships them as its locale files; the server has no i18next
 * instance of the app, so the app passes the same JSON trees (`locales`: language → namespace →
 * tree), as it imports any JSON on its server function. From them this module writes, per
 * language, the app-layer texts of each (verb, table):
 *   - `capability.<verb>.<table>.title` / `.description`: the framework's sentence
 *     (`capability.entity.<verb>.*`, in `ai_<lang>.json`) nested with the entity's name and
 *     plural (i18next `$t(key, {...})`), so the framework or the editor rewords every table at
 *     once and each language keeps its own word order; the title is a button's default, the
 *     description the router's meaning of the pair. The app's own text of the same key wins (its
 *     `messages` merged after these), the editor's over both;
 *   - `capability.<verb>.input.table.options.<table>`: the entity's plural, the table's title
 *     in the verb's picklist (`describe`, MCP) and in the admin's rows.
 * The entity's name and plural are required in the fallback language (a language holding none
 * of the entity's namespace is skipped). {@link fallbackLabel} reads a label in the fallback
 * language: what Jev reads of a table (`search`).
 *
 * @version 0.2.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import type { AIEntityVerb, AnyEntity } from '@donotdev/core/server';

import { flattenMessages } from '../capabilities/translate.js';
import type { Messages } from '../capabilities/translate.js';

/** An app's entity locale trees: language → namespace → the parsed locale JSON. */
export type EntityLocales = Readonly<Record<string, Readonly<Record<string, unknown>>>>;

/** Where the framework's sentences of the entity verbs sit. */
const FRAMEWORK = 'capability.entity';

/** The namespace of a base field's label (`crud:fields.status`). */
const NS_SEPARATOR = ':';

/** The flat texts of one language's namespaces, read lazily. */
function namespaceTexts(trees: Readonly<Record<string, unknown>>): (ns: string) => Messages {
  const flat = new Map<string, Messages>();
  return (ns) => {
    let texts = flat.get(ns);
    if (!texts) {
      texts = flattenMessages(trees[ns] ?? {});
      flat.set(ns, texts);
    }
    return texts;
  };
}

/**
 * The entity's name and plural in one language, or the problems found (missing, or holding a
 * double quote or a backslash, which the nested text's options cannot carry).
 */
function namesOf(
  entity: AnyEntity,
  texts: Messages,
  language: string
): { names: { entity: string; entities: string } | null; problems: string[] } {
  const problems: string[] = [];
  const read = (key: string) => {
    const text = texts[key];
    if (typeof text !== 'string' || text.length === 0)
      problems.push(`${entity.collection}: "${key}" is missing in locales.${language}["${entity.namespace}"]`);
    else if (/["\\]/.test(text))
      problems.push(`${entity.collection}: "${key}" in ${language} holds a double quote or a backslash`);
    else return text;
    return null;
  };
  const singular = read('name');
  const plural = read('namePlural');
  return { names: singular && plural ? { entity: singular, entities: plural } : null, problems };
}

/** One opted-in table: its entity and the verbs it is opted in for. */
export interface EntityTextPlan {
  table: string;
  entity: AnyEntity;
  verbs: readonly AIEntityVerb[];
}

/**
 * The app-layer texts of the entity verbs, per language of `locales` (see the file header), and
 * the problems found (an entity's namespace, name or plural missing in the fallback language).
 *
 * @param plans - Each table, its entity and verbs
 * @param locales - The app's entity locale trees
 * @param fallback - The language every request falls back to (its texts are required)
 * @returns The texts per language, and the problems
 */
export function entityMessages(
  plans: readonly EntityTextPlan[],
  locales: EntityLocales,
  fallback: string
): { messages: Record<string, Record<string, string>>; problems: string[] } {
  const messages: Record<string, Record<string, string>> = {};
  const problems: string[] = [];
  if (!locales[fallback]) problems.push(`locales: the fallback language "${fallback}" is missing`);
  for (const [language, trees] of Object.entries(locales)) {
    const ns = namespaceTexts(trees);
    const out: Record<string, string> = {};
    for (const { table, entity, verbs } of plans) {
      if (!(entity.namespace in trees)) {
        if (language === fallback)
          problems.push(`${entity.collection}: locales.${language} has no "${entity.namespace}" namespace`);
        continue;
      }
      const named = namesOf(entity, ns(entity.namespace), language);
      if (!named.names) {
        problems.push(...named.problems);
        continue;
      }
      const params = JSON.stringify(named.names);
      for (const verb of verbs) {
        out[`capability.${verb}.${table}.title`] = `$t(${FRAMEWORK}.${verb}.title, ${params})`;
        out[`capability.${verb}.${table}.description`] = `$t(${FRAMEWORK}.${verb}.description, ${params})`;
        out[`capability.${verb}.input.table.options.${table}`] = named.names.entities;
      }
    }
    messages[language] = out;
  }
  return { messages, problems };
}

/**
 * A label key of an entity (a field's, an option's, `name`) in the fallback language, else the
 * key itself: what Jev reads.
 *
 * @param entity - The entity
 * @param key - The label key (`fields.skinType`, `crud:fields.status`)
 * @param locales - The app's entity locale trees
 * @param fallback - The fallback language
 * @returns The label
 */
export function fallbackLabel(entity: AnyEntity, key: string, locales: EntityLocales, fallback: string): string {
  const at = key.indexOf(NS_SEPARATOR);
  const [ns, path] = at > 0 ? [key.slice(0, at), key.slice(at + 1)] : [entity.namespace, key];
  return flattenMessages(locales[fallback]?.[ns] ?? {})[path] ?? key;
}
