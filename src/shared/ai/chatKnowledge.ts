// packages/functions/src/shared/ai/chatKnowledge.ts

/**
 * @fileoverview The bot's knowledge base, server side
 * @description What the feeders share (owner 2026-12-08): the rule each level's rows carry (read
 * from the bot's latest release rows), the hash that leaves unchanged rows untouched, and the
 * sync of one feeder's entries into `CHAT_KNOWLEDGE.TABLE` (service role): new rows inserted,
 * changed rows updated, unchanged rows left, rows of that feeder whose key vanished deleted. A
 * feeder's rows: the app feeder's carry `source` `CHAT_KNOWLEDGE.SOURCE_APP`, the crawler's a page
 * URL. Also the crawler's parsing: a sitemap's page URLs and a page's `FAQPage` JSON-LD.
 *
 * @version 0.1.0
 * @since 0.3.3
 * @author AMBROISE PARK Consulting
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import {
  CHAT_AUDIENCES,
  CHAT_KNOWLEDGE,
  CHAT_RELEASES_TABLE,
} from '@donotdev/core/server';
import type {
  ChatAudience,
  ChatKnowledgeInput,
  ChatKnowledgeRefreshResult,
} from '@donotdev/core/server';

/** Which feeder writes: the app's (`source` `SOURCE_APP`) or the crawler (`source` a page URL). */
export type ChatKnowledgeFeeder = 'app' | 'crawl';

/** One entry to store: a feeder's entry and where it was read. */
export interface ChatKnowledgeSourced extends ChatKnowledgeInput {
  source: string;
}

/** The rule columns a level's rows carry (as the release rows of that level). */
export interface ChatKnowledgeRule {
  rule_required: boolean;
  rule_role: string | null;
  rule_tier: string | null;
}

/** A stored row as the sync reads it. */
interface StoredRow {
  id: string;
  language: string;
  audience: string;
  key: string;
  hash: string;
}

/** The identity of a row within the bot: language, level, key. */
const identity = (row: { language: string; audience: string; key: string }) =>
  `${row.language}\u0000${row.audience}\u0000${row.key}`;

/** SHA-256 of `text`, hex. */
export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * The hash of everything a row stores but its identity and `fetchedAt`: kind, question, answer,
 * source and the level's rule. Same hash, nothing to write.
 *
 * @param entry - The entry and its source
 * @param rule - Its level's rule
 * @returns SHA-256, hex
 */
export function chatKnowledgeHash(
  entry: ChatKnowledgeSourced,
  rule: ChatKnowledgeRule
): Promise<string> {
  return sha256Hex(
    JSON.stringify([
      'faq',
      entry.question,
      entry.answer,
      entry.source,
      rule.rule_required,
      rule.rule_role,
      rule.rule_tier,
    ])
  );
}

/**
 * The rule of each level the bot uses, from its latest release rows (service role): the rows a
 * level's knowledge carries, as its releases do.
 *
 * @param admin - Service-role client
 * @param bot - The bot (tenant id)
 * @returns Rule per level of the latest version
 * @throws {Error} The read fails, or the bot has no release (publish it first)
 */
export async function readChatKnowledgeRules(
  admin: SupabaseClient,
  bot: string
): Promise<Partial<Record<ChatAudience, ChatKnowledgeRule>>> {
  const { data, error } = await admin
    .from(CHAT_RELEASES_TABLE)
    .select('version, audience, rule_required, rule_role, rule_tier')
    .eq('tenant_id', bot);
  if (error) throw new Error(`Chatbot "${bot}": release read failed: ${error.message}`);
  const rows = (data ?? []) as (ChatKnowledgeRule & { version: number; audience: ChatAudience })[];
  if (rows.length === 0) throw new Error(`Chatbot "${bot}" has no release: publish it first`);
  const latest = Math.max(...rows.map((row) => row.version));
  return Object.fromEntries(
    rows
      .filter((row) => row.version === latest)
      .map((row) => [
        row.audience,
        { rule_required: row.rule_required, rule_role: row.rule_role, rule_tier: row.rule_tier },
      ])
  );
}

/**
 * Stores one feeder's entries for a bot: inserts new ones, updates changed ones (another hash),
 * leaves unchanged ones, deletes that feeder's rows whose identity (language, level, key) is
 * gone. Service role; every write fails loud.
 *
 * @param admin - Service-role client
 * @param bot - The bot (tenant id)
 * @param feeder - Which feeder's rows these are
 * @param entries - All of the feeder's entries (its whole set, not a delta)
 * @param now - Time of the run (`fetchedAt` of written rows)
 * @returns Rows written, unchanged, deleted
 * @throws {Error} An entry out of bounds, a level the bot does not use, two entries with one
 *   identity, a failed read or write
 */
export async function syncChatKnowledge(
  admin: SupabaseClient,
  bot: string,
  feeder: ChatKnowledgeFeeder,
  entries: readonly ChatKnowledgeSourced[],
  now: Date
): Promise<ChatKnowledgeRefreshResult> {
  const rules = await readChatKnowledgeRules(admin, bot);
  const incoming = new Map<string, Record<string, unknown>>();
  for (const entry of entries) {
    checkEntry(bot, entry);
    const rule = rules[entry.audience];
    if (!rule) throw new Error(`Chatbot "${bot}" does not use level "${entry.audience}"`);
    const id = identity(entry);
    if (incoming.has(id)) {
      throw new Error(
        `Chatbot "${bot}": two knowledge entries "${entry.key}" (${entry.language}, ${entry.audience})`
      );
    }
    incoming.set(id, {
      tenant_id: bot,
      language: entry.language,
      audience: entry.audience,
      ...rule,
      kind: 'faq',
      key: entry.key,
      question: entry.question,
      answer: entry.answer,
      source: entry.source,
      hash: await chatKnowledgeHash(entry, rule),
      fetched_at: now.toISOString(),
    });
  }

  const read = admin
    .from(CHAT_KNOWLEDGE.TABLE)
    .select('id, language, audience, key, hash')
    .eq('tenant_id', bot);
  const { data, error } = await (feeder === 'app'
    ? read.eq('source', CHAT_KNOWLEDGE.SOURCE_APP)
    : read.neq('source', CHAT_KNOWLEDGE.SOURCE_APP));
  if (error) throw new Error(`Chatbot "${bot}": knowledge read failed: ${error.message}`);
  const stored = new Map(((data ?? []) as StoredRow[]).map((row) => [identity(row), row]));

  const inserts: Record<string, unknown>[] = [];
  let unchanged = 0;
  for (const [id, row] of incoming) {
    const existing = stored.get(id);
    if (!existing) inserts.push(row);
    else if (existing.hash === row.hash) unchanged += 1;
    else {
      const { error: updateError } = await admin
        .from(CHAT_KNOWLEDGE.TABLE)
        .update(row)
        .eq('id', existing.id);
      if (updateError) {
        throw new Error(`Chatbot "${bot}": knowledge update failed: ${updateError.message}`);
      }
    }
  }
  if (inserts.length > 0) {
    const { error: insertError } = await admin.from(CHAT_KNOWLEDGE.TABLE).insert(inserts);
    if (insertError) {
      throw new Error(`Chatbot "${bot}": knowledge insert failed: ${insertError.message}`);
    }
  }
  const gone = [...stored].filter(([id]) => !incoming.has(id)).map(([, row]) => row.id);
  if (gone.length > 0) {
    const { error: deleteError } = await admin
      .from(CHAT_KNOWLEDGE.TABLE)
      .delete()
      .in('id', gone);
    if (deleteError) {
      throw new Error(`Chatbot "${bot}": knowledge delete failed: ${deleteError.message}`);
    }
  }
  return { written: incoming.size - unchanged, unchanged, deleted: gone.length };
}

/** Refuses an entry the table would refuse (its CHECK constraints), naming it. */
function checkEntry(bot: string, entry: ChatKnowledgeSourced): void {
  const bounds: [string, string, number][] = [
    ['key', entry.key, CHAT_KNOWLEDGE.KEY_MAX],
    ['question', entry.question, CHAT_KNOWLEDGE.QUESTION_MAX],
    ['answer', entry.answer, CHAT_KNOWLEDGE.ANSWER_MAX],
    ['source', entry.source, CHAT_KNOWLEDGE.SOURCE_MAX],
  ];
  for (const [name, value, max] of bounds) {
    if (value.trim().length === 0 || value.length > max) {
      throw new Error(
        `Chatbot "${bot}": knowledge entry "${entry.key}" has a ${name} of ${value.length} characters (1 to ${max})`
      );
    }
  }
  if (!(CHAT_AUDIENCES as readonly string[]).includes(entry.audience)) {
    throw new Error(`Chatbot "${bot}": knowledge entry "${entry.key}" has no level of CHAT_AUDIENCES`);
  }
}

// =============================================================================
// Crawler parsing
// =============================================================================

/** The `<loc>` URLs of a sitemap, and whether it is a sitemap index (its URLs are sitemaps). */
export function parseSitemap(xml: string): { index: boolean; urls: string[] } {
  const urls = [...xml.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/gi)].map((match) =>
    decodeEntities(match[1]!)
  );
  return { index: /<sitemapindex[\s>]/i.test(xml), urls };
}

/** Named and numeric HTML entities of a text. */
function decodeEntities(text: string): string {
  const named: Record<string, string> = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' ',
  };
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
    if (name[0] === '#') {
      const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : Number(name.slice(1));
      return String.fromCodePoint(code);
    }
    return named[name.toLowerCase()] ?? whole;
  });
}

/** A JSON-LD answer's text as plain text: tags removed (a `<br>` or `</p>` a line break), entities decoded, spaces trimmed. */
function plainText(html: string): string {
  return decodeEntities(
    html
      .replace(/<br\s*\/?>|<\/p>|<\/li>/gi, '\n')
      .replace(/<[^>]*>/g, '')
  )
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Every JSON-LD node of a parsed block: arrays and `@graph` flattened. */
function jsonLdNodes(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) return value.flatMap(jsonLdNodes);
  if (typeof value !== 'object' || value === null) return [];
  const node = value as Record<string, unknown>;
  return [node, ...('@graph' in node ? jsonLdNodes(node['@graph']) : [])];
}

/** Whether a JSON-LD node is of `type` (`@type` a string or a list). */
const isType = (node: Record<string, unknown>, type: string): boolean =>
  Array.isArray(node['@type']) ? node['@type'].includes(type) : node['@type'] === type;

/** One question of a page's `FAQPage`. */
export interface ChatFaqPageEntry {
  question: string;
  answer: string;
}

/**
 * The `FAQPage` questions of a page (JSON-LD `mainEntity`: `Question` with `name` and
 * `acceptedAnswer.text`, its HTML made plain text) and its language (`<html lang>`).
 *
 * @param html - The page
 * @param url - The page URL (errors)
 * @returns The page's language (null without `lang`) and its questions (none: no `FAQPage`)
 * @throws {Error} A JSON-LD block that is not JSON
 */
export function parseChatFaqPage(
  html: string,
  url: string
): { language: string | null; entries: ChatFaqPageEntry[] } {
  const lang = /<html\b[^>]*\blang\s*=\s*["']?([^"'\s>]+)/i.exec(html)?.[1] ?? null;
  const entries: ChatFaqPageEntry[] = [];
  const blocks = html.matchAll(
    /<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi
  );
  for (const block of blocks) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(block[1]!);
    } catch (error) {
      throw new Error(
        `${url}: a JSON-LD block is not JSON (${error instanceof Error ? error.message : String(error)})`
      );
    }
    for (const page of jsonLdNodes(parsed).filter((node) => isType(node, 'FAQPage'))) {
      for (const question of jsonLdNodes(page.mainEntity).filter((node) => isType(node, 'Question'))) {
        const accepted = jsonLdNodes(question.acceptedAnswer)[0];
        const name = typeof question.name === 'string' ? plainText(question.name) : '';
        const text = typeof accepted?.text === 'string' ? plainText(accepted.text) : '';
        if (name !== '' && text !== '') entries.push({ question: name, answer: text });
      }
    }
  }
  return { language: lang, entries };
}

/**
 * The stable key of a crawled question: the first 32 hex digits of the SHA-256 of its page URL
 * and its question (a reworded question is a new entry, the old one deleted).
 */
export async function chatCrawlKey(url: string, question: string): Promise<string> {
  return (await sha256Hex(`${url}\n${question}`)).slice(0, 32);
}
