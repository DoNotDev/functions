// packages/functions/src/supabase/ai/createChatCrawlFunction.ts

/**
 * @fileoverview The site crawler feeder (framework function `chatbot-crawl`)
 * @description Reads the site's FAQ for one bot (owner 2026-12-08): fetches the sitemap (a
 * sitemap index: each of its sitemaps), then each page of the sitemap's origin (the first
 * `CHAT_KNOWLEDGE.PAGES_MAX`), and keeps every `FAQPage` JSON-LD question (`mainEntity`
 * `Question` / `acceptedAnswer`) in the page's language (`<html lang>`), level `public`, `source`
 * the page URL, key a hash of the URL and the question. The sync writes what changed and deletes
 * the crawled rows whose key vanished (`syncChatKnowledge`, service role). The page HTML is read
 * as served: a FAQ rendered only in the browser is not seen. Admins only.
 *
 * @version 0.1.0
 * @since 0.3.3
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import { CHAT_KNOWLEDGE } from '@donotdev/core/server';
import type { ChatKnowledgeRefreshResult } from '@donotdev/core/server';

import {
  chatCrawlKey,
  parseChatFaqPage,
  parseSitemap,
  syncChatKnowledge,
} from '../../shared/ai/chatKnowledge.js';
import type { ChatKnowledgeSourced } from '../../shared/ai/chatKnowledge.js';
import { createSupabaseHandler } from '../baseFunction.js';

/** Options of {@link createChatCrawlFunction}. */
export interface ChatCrawlFunctionOptions {
  /** The bot (tenant id) the entries are for. */
  bot: string;
  /** The site's sitemap (or sitemap index); only pages of its origin are read. */
  sitemapUrl: string;
  /** The HTTP client, injectable for tests. Default `fetch`. */
  fetch?: typeof fetch;
  /** Time of a run, injectable for tests. Default `new Date()`. */
  now?: () => Date;
}

/**
 * Reads the site's `FAQPage` questions: the sitemap's pages of its origin, in order, at most
 * `CHAT_KNOWLEDGE.PAGES_MAX`.
 *
 * @param get - HTTP client
 * @param sitemapUrl - The sitemap (or sitemap index)
 * @returns The questions as `public` entries, `source` their page
 * @throws {Error} A failed fetch, a page with questions and no `<html lang>`
 */
export async function crawlChatFaq(
  get: typeof fetch,
  sitemapUrl: string
): Promise<ChatKnowledgeSourced[]> {
  const origin = new URL(sitemapUrl).origin;
  const read = async (url: string): Promise<string> => {
    const response = await get(url, { signal: AbortSignal.timeout(CHAT_KNOWLEDGE.FETCH_TIMEOUT_MS) });
    if (!response.ok) throw new Error(`${CHAT_KNOWLEDGE.CRAWL_FUNCTION}: ${url} answered ${response.status}`);
    return response.text();
  };
  const sameOrigin = (url: string) => new URL(url, origin).origin === origin;
  const root = parseSitemap(await read(sitemapUrl));
  const pages = root.index
    ? (await Promise.all(root.urls.filter(sameOrigin).map(async (url) => parseSitemap(await read(url)).urls))).flat()
    : root.urls;
  const entries: ChatKnowledgeSourced[] = [];
  for (const url of pages.filter(sameOrigin).slice(0, CHAT_KNOWLEDGE.PAGES_MAX)) {
    const page = parseChatFaqPage(await read(url), url);
    if (page.entries.length === 0) continue;
    if (page.language === null) {
      throw new Error(`${CHAT_KNOWLEDGE.CRAWL_FUNCTION}: ${url} has FAQ questions and no <html lang>`);
    }
    for (const { question, answer } of page.entries) {
      entries.push({
        language: page.language,
        audience: 'public',
        key: await chatCrawlKey(url, question),
        question,
        answer,
        source: url,
      });
    }
  }
  return entries;
}

/**
 * Creates the crawler (`CHAT_KNOWLEDGE.CRAWL_FUNCTION`): no body, admins only; returns the rows
 * written, unchanged and deleted.
 *
 * @param options - The bot, the sitemap
 * @returns Supabase Edge Function handler
 * @throws {Error} `sitemapUrl` is not a URL
 */
export function createChatCrawlFunction(options: ChatCrawlFunctionOptions) {
  new URL(options.sitemapUrl);
  const get = options.fetch ?? fetch;
  const now = options.now ?? (() => new Date());
  return createSupabaseHandler(
    CHAT_KNOWLEDGE.CRAWL_FUNCTION,
    v.object({}),
    async (_data, ctx): Promise<ChatKnowledgeRefreshResult> =>
      syncChatKnowledge(
        ctx.supabaseAdmin,
        options.bot,
        'crawl',
        await crawlChatFaq(get, options.sitemapUrl),
        now()
      ),
    'admin'
  );
}
