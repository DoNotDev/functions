// packages/functions/src/shared/ai/builtins/faqSync.ts

/**
 * @fileoverview The `faqSync` built-in: the site's FAQ crawl into the faq store
 * @description One feeder, the site crawl (`sitemap`: every `FAQPage` JSON-LD question of the
 * sitemap's pages of its origin, the first `AI_FAQ.PAGES_MAX`, in the page's `<html lang>`, for
 * everyone). The app's own entries are not stored: `faq({ entries })` reads them live. Each run
 * gives the crawl's whole set: the store inserts new rows, updates rows whose hash changed, leaves
 * the rest and deletes the crawl's rows that vanished, atomically. Entries out of bounds, two with
 * one identity (language, key) or a page with questions and no language fail the run loudly:
 * nothing is written. Gated by the app's `when` (no framework
 * permission name). The page HTML is read as served: a FAQ rendered only in the browser is not seen.
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import { AI_FAQ } from '@donotdev/core/server';
import type { Action, When } from '@donotdev/core/server';

import { defineCapability } from '../capabilities/define.js';
import type { Capability } from '../capabilities/define.js';
import { sha256Hex } from '../../idempotency/fingerprint.js';
import type { FaqRow } from '../capabilities/stores.js';

const bounded = (max: number) => v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(max));

/** One entry the app gives (`faq({ entries })`). */
export const FaqEntryInputSchema = v.object({
  language: v.pipe(v.string(), v.minLength(2), v.maxLength(35)),
  key: bounded(AI_FAQ.KEY_MAX),
  question: bounded(AI_FAQ.QUESTION_MAX),
  answer: bounded(AI_FAQ.ANSWER_MAX),
  /** The permission a caller must hold to read it; absent or null: everyone. */
  permission: v.optional(v.nullable(v.pipe(v.string(), v.minLength(1), v.maxLength(120)))),
  /** Follow-up buttons (other entries, capabilities), filtered by `when` when shown. */
  actions: v.optional(
    v.array(
      v.object({
        name: v.string(),
        arguments: v.optional(v.record(v.string(), v.unknown())),
        title: v.optional(v.string()),
      })
    )
  ),
});

/** One entry the app gives. */
export type FaqEntryInput = v.InferInput<typeof FaqEntryInputSchema>;

/** What `faqSync` needs from the app. */
export interface FaqSyncOptions {
  /** Who may run it (the app's admins): required, there is no framework permission. */
  when: When;
  /** The site's sitemap (or sitemap index); only pages of its origin are read. */
  sitemap: string;
  /** The HTTP client, injectable for tests. Default `fetch`. */
  fetch?: typeof fetch;
}

const ResultSchema = v.object({ written: v.number(), unchanged: v.number(), deleted: v.number() });

/**
 * The hash of everything a row stores but its identity: an unchanged entry is not written again.
 *
 * @param row - The row without its hash
 * @returns SHA-256, hex
 */
export function faqRowHash(row: Omit<FaqRow, 'hash'>): Promise<string> {
  return sha256Hex(
    JSON.stringify([row.question, row.answer, row.permission, row.actions, row.source])
  );
}

/** The crawl's rows, checked: bounds (the table's CHECKs) and one row per identity. */
async function toRows(
  entries: readonly (FaqEntryInput & { source?: string | null })[]
): Promise<FaqRow[]> {
  const seen = new Set<string>();
  const rows: FaqRow[] = [];
  for (const raw of entries) {
    const parsed = v.safeParse(FaqEntryInputSchema, raw);
    if (!parsed.success)
      throw new Error(`faqSync: entry "${raw.key}" (${raw.language}) is invalid: ${parsed.issues[0]?.message}`);
    const entry = parsed.output;
    const id = `${entry.language}\u0000${entry.key}`;
    if (seen.has(id)) throw new Error(`faqSync: two entries "${entry.key}" (${entry.language})`);
    seen.add(id);
    const source = raw.source ?? null;
    if (source !== null && source.length > AI_FAQ.SOURCE_MAX)
      throw new Error(`faqSync: entry "${entry.key}" has a source over ${AI_FAQ.SOURCE_MAX} characters`);
    const row = {
      language: entry.language,
      key: entry.key,
      question: entry.question,
      answer: entry.answer,
      permission: entry.permission ?? null,
      actions: (entry.actions ?? []) as readonly Action[],
      source,
    };
    rows.push({ ...row, hash: await faqRowHash(row) });
  }
  return rows;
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
      const code =
        name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : Number(name.slice(1));
      return String.fromCodePoint(code);
    }
    return named[name.toLowerCase()] ?? whole;
  });
}

/**
 * A JSON-LD answer's text as plain text: tags removed (a `<br>`, `</p>` or `</li>` a line break,
 * kept: `stripHtmlTags` of core collapses them), entities decoded, spaces trimmed.
 */
function plainText(html: string): string {
  return decodeEntities(html.replace(/<br\s*\/?>|<\/p>|<\/li>/gi, '\n').replace(/<[^>]*>/g, ''))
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

/**
 * The `FAQPage` questions of a page (JSON-LD `mainEntity`: `Question` with `name` and
 * `acceptedAnswer.text`, its HTML made plain text) and its language (`<html lang>`).
 *
 * @param html - The page
 * @param url - The page URL (errors)
 * @returns The page's language (null without `lang`) and its questions (none: no `FAQPage`)
 * @throws {Error} A JSON-LD block that is not JSON
 */
export function parseFaqPage(
  html: string,
  url: string
): { language: string | null; entries: { question: string; answer: string }[] } {
  const lang = /<html\b[^>]*\blang\s*=\s*["']?([^"'\s>]+)/i.exec(html)?.[1] ?? null;
  const entries: { question: string; answer: string }[] = [];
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
 * Reads the site's `FAQPage` questions: the sitemap's pages of its origin, in order, at most
 * `AI_FAQ.PAGES_MAX`; key = the first 32 hex digits of SHA-256(page URL, question) (a reworded
 * question is a new entry, the old one deleted).
 *
 * @param get - HTTP client
 * @param sitemapUrl - The sitemap (or sitemap index)
 * @returns The questions as entries for everyone, `source` their page
 * @throws {Error} A failed fetch, a page with questions and no `<html lang>`
 */
export async function crawlFaq(
  get: typeof fetch,
  sitemapUrl: string
): Promise<(FaqEntryInput & { source: string })[]> {
  const origin = new URL(sitemapUrl).origin;
  const read = async (url: string): Promise<string> => {
    const response = await get(url, { signal: AbortSignal.timeout(AI_FAQ.FETCH_TIMEOUT_MS) });
    if (!response.ok) throw new Error(`faqSync: ${url} answered ${response.status}`);
    return response.text();
  };
  const sameOrigin = (url: string) => new URL(url, origin).origin === origin;
  const root = parseSitemap(await read(sitemapUrl));
  const pages = root.index
    ? (
        await Promise.all(
          root.urls.filter(sameOrigin).map(async (url) => parseSitemap(await read(url)).urls)
        )
      ).flat()
    : root.urls;
  const entries: (FaqEntryInput & { source: string })[] = [];
  for (const url of pages.filter(sameOrigin).slice(0, AI_FAQ.PAGES_MAX)) {
    const page = parseFaqPage(await read(url), url);
    if (page.entries.length === 0) continue;
    if (page.language === null)
      throw new Error(`faqSync: ${url} has FAQ questions and no <html lang>`);
    for (const { question, answer } of page.entries)
      entries.push({
        language: page.language,
        key: (await sha256Hex(`${url}\n${question}`)).slice(0, 32),
        question,
        answer,
        source: url,
      });
  }
  return entries;
}

/**
 * The `faqSync` built-in (see the file header): returns the crawl's counts.
 *
 * @param o - Its `when` (required) and the sitemap
 * @returns The capability
 * @throws {Error} A `sitemap` that is not a URL
 */
export function faqSync<P = unknown>(o: FaqSyncOptions): Capability<P> {
  new URL(o.sitemap);
  const get = o.fetch ?? fetch;
  return defineCapability({
    name: 'faqSync',
    when: o.when,
    inputSchema: v.object({}),
    outputSchema: v.object({ crawl: ResultSchema }),
    // replaces whole sets (destructive), the same run twice changes nothing more (idempotent)
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    handler: async (_input, ctx) => {
      const crawl = await ctx.stores.faq.sync('crawl', await toRows(await crawlFaq(get, o.sitemap)));
      return { resultType: 'complete', structuredContent: { crawl } };
    },
  });
}
