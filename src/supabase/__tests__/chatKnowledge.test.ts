/**
 * @fileoverview Unit tests for the knowledge feeders: the sync (`syncChatKnowledge`: the levels'
 * rules from the latest release, new rows inserted, the same hash left untouched, a changed one
 * updated, a vanished key deleted, only the feeder's own rows), the app feeder and the crawler
 * (admins only; a sitemap index, pages of the sitemap's origin only, `FAQPage` JSON-LD read from a
 * fixture page with its `<html lang>`). The service-role client is an in-memory fake; the base
 * handler is stubbed.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { createSupabaseHandler } = vi.hoisted(() => ({
  createSupabaseHandler: vi.fn(() => async () => new Response()),
}));
vi.mock('../baseFunction.js', () => ({ createSupabaseHandler }));

import { CHAT_KNOWLEDGE } from '@donotdev/core/server';
import type { ChatKnowledgeRefreshResult } from '@donotdev/core/server';

import { createChatCrawlFunction, crawlChatFaq } from '../ai/createChatCrawlFunction.js';
import { createChatKnowledgeFunction } from '../ai/createChatKnowledgeFunction.js';
import { parseChatFaqPage, syncChatKnowledge } from '../../shared/ai/chatKnowledge.js';
import type { ChatKnowledgeSourced } from '../../shared/ai/chatKnowledge.js';

type Row = Record<string, unknown> & { id: string };

/**
 * A service-role client over in-memory tables: select with `eq` / `neq` filters, insert, update
 * and delete by id. Every write is recorded.
 */
function adminClient(tables: Record<string, Row[]>) {
  const writes: [string, unknown][] = [];
  let next = 1;
  const from = (table: string) => {
    const rows = (tables[table] ??= []);
    const filters: ((row: Row) => boolean)[] = [];
    const read = {
      eq: (column: string, value: unknown) => (filters.push((r) => r[column] === value), read),
      neq: (column: string, value: unknown) => (filters.push((r) => r[column] !== value), read),
      then: (resolve: (result: { data: Row[]; error: null }) => void) =>
        resolve({ data: rows.filter((r) => filters.every((f) => f(r))), error: null }),
    };
    const done = { error: null };
    return {
      select: () => read,
      insert: async (inserted: Record<string, unknown>[]) => {
        writes.push(['insert', inserted.map((r) => r.key)]);
        for (const r of inserted) rows.push({ ...r, id: `r${next++}` });
        return done;
      },
      update: (patch: Record<string, unknown>) => ({
        eq: async (_column: 'id', id: string) => {
          writes.push(['update', patch.key]);
          Object.assign(rows.find((r) => r.id === id)!, patch);
          return done;
        },
      }),
      delete: () => ({
        in: async (_column: 'id', ids: string[]) => {
          writes.push(['delete', ids]);
          tables[table] = rows.filter((r) => !ids.includes(r.id));
          return done;
        },
      }),
    };
  };
  return { client: { from } as never, writes, tables };
}

/** Release rows of the bot: version 1 then 2 (pro moved from a tier to a role). */
const releases = (): Row[] => [
  { id: 'v1p', version: 1, audience: 'public', rule_required: false, rule_role: null, rule_tier: null },
  { id: 'v1x', version: 1, audience: 'pro', rule_required: false, rule_role: null, rule_tier: 'pro' },
  { id: 'v2p', version: 2, audience: 'public', rule_required: false, rule_role: null, rule_tier: null },
  { id: 'v2x', version: 2, audience: 'pro', rule_required: false, rule_role: 'pro', rule_tier: null },
].map((r) => ({ ...r, tenant_id: 'shop' }));

const entry = (key: string, answer: string, audience: 'public' | 'pro' = 'public'): ChatKnowledgeSourced => ({
  language: 'en',
  audience,
  key,
  question: `Question ${key}?`,
  answer,
  source: CHAT_KNOWLEDGE.SOURCE_APP,
});
const now = new Date('2026-12-08T10:00:00.000Z');

describe('syncChatKnowledge', () => {
  it('inserts new entries with the latest release rule; the same hash is a no-op; a change is updated; a vanished key is deleted', async () => {
    const db = adminClient({ chatbot_releases: releases() });
    const first = await syncChatKnowledge(db.client, 'shop', 'app', [entry('delivery', '48h'), entry('moq', '50', 'pro')], now);
    expect(first).toEqual<ChatKnowledgeRefreshResult>({ written: 2, unchanged: 0, deleted: 0 });
    const stored = db.tables[CHAT_KNOWLEDGE.TABLE]!;
    expect(stored.find((r) => r.key === 'moq')).toMatchObject({
      tenant_id: 'shop',
      language: 'en',
      audience: 'pro',
      rule_required: false,
      rule_role: 'pro',
      rule_tier: null,
      kind: 'faq',
      question: 'Question moq?',
      answer: '50',
      source: 'app',
      fetched_at: now.toISOString(),
    });
    expect(stored[0]!.hash).toMatch(/^[0-9a-f]{64}$/);

    db.writes.length = 0;
    const same = await syncChatKnowledge(db.client, 'shop', 'app', [entry('delivery', '48h'), entry('moq', '50', 'pro')], now);
    expect(same).toEqual({ written: 0, unchanged: 2, deleted: 0 });
    expect(db.writes).toEqual([]);

    const changed = await syncChatKnowledge(db.client, 'shop', 'app', [entry('delivery', '24h')], now);
    expect(changed).toEqual({ written: 1, unchanged: 0, deleted: 1 });
    expect(db.writes).toEqual([['update', 'delivery'], ['delete', [stored.find((r) => r.key === 'moq')!.id]]]);
    expect(db.tables[CHAT_KNOWLEDGE.TABLE]!.map((r) => [r.key, r.answer])).toEqual([['delivery', '24h']]);
  });

  it("touches only the feeder's own rows: the crawler never deletes the app's, nor the app the crawler's", async () => {
    const db = adminClient({ chatbot_releases: releases() });
    await syncChatKnowledge(db.client, 'shop', 'app', [entry('delivery', '48h')], now);
    const page = { ...entry('abc', 'From the site'), source: 'https://shop.test/faq' };
    expect(await syncChatKnowledge(db.client, 'shop', 'crawl', [page], now)).toEqual({ written: 1, unchanged: 0, deleted: 0 });
    expect(await syncChatKnowledge(db.client, 'shop', 'app', [], now)).toEqual({ written: 0, unchanged: 0, deleted: 1 });
    expect(db.tables[CHAT_KNOWLEDGE.TABLE]!.map((r) => r.key)).toEqual(['abc']);
  });

  it('fails loud: no release, a level the bot does not use, two entries with one identity, an empty answer', async () => {
    await expect(syncChatKnowledge(adminClient({}).client, 'shop', 'app', [], now)).rejects.toThrow(/publish it first/);
    const db = adminClient({ chatbot_releases: releases() });
    await expect(syncChatKnowledge(db.client, 'shop', 'app', [{ ...entry('a', 'x'), audience: 'staff' }], now)).rejects.toThrow(
      /does not use level "staff"/
    );
    await expect(syncChatKnowledge(db.client, 'shop', 'app', [entry('a', 'x'), entry('a', 'y')], now)).rejects.toThrow(
      /two knowledge entries "a"/
    );
    await expect(syncChatKnowledge(db.client, 'shop', 'app', [entry('a', ' ')], now)).rejects.toThrow(/answer of 1 characters/);
  });
});

/** A page with a `FAQPage` in a `@graph`, HTML in an answer, and another JSON-LD block. */
const FAQ_PAGE = `<!doctype html>
<html lang="fr"><head>
<script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization","name":"Shop"}</script>
<script type="application/ld+json">
{"@context":"https://schema.org","@graph":[{"@type":"WebPage"},{"@type":"FAQPage","mainEntity":[
  {"@type":"Question","name":"Quels sont les délais de livraison ?","acceptedAnswer":{"@type":"Answer","text":"<p>48&nbsp;h en France.</p><p>5 jours en <b>Europe</b>.</p>"}},
  {"@type":"Question","name":"Puis-je retourner un produit ?","acceptedAnswer":[{"@type":"Answer","text":"Oui, sous 30 jours &amp; sans frais."}]}
]}]}
</script></head><body></body></html>`;

describe('the crawler', () => {
  beforeEach(() => createSupabaseHandler.mockClear());

  it('parses FAQPage JSON-LD (a @graph, an answer list, HTML made plain text) and the page language', () => {
    expect(parseChatFaqPage(FAQ_PAGE, 'https://shop.test/faq')).toEqual({
      language: 'fr',
      entries: [
        { question: 'Quels sont les délais de livraison ?', answer: '48 h en France.\n5 jours en Europe.' },
        { question: 'Puis-je retourner un produit ?', answer: 'Oui, sous 30 jours & sans frais.' },
      ],
    });
    expect(parseChatFaqPage('<html lang="en"><body>no FAQ</body></html>', 'x').entries).toEqual([]);
    expect(() => parseChatFaqPage('<script type="application/ld+json">{oops</script>', 'https://shop.test/bad')).toThrow(
      /https:\/\/shop.test\/bad: a JSON-LD block is not JSON/
    );
  });

  it('follows a sitemap index, reads only pages of its origin, keys by page and question, public level', async () => {
    const pages: Record<string, string> = {
      'https://shop.test/sitemap.xml':
        '<sitemapindex><sitemap><loc>https://shop.test/pages.xml</loc></sitemap><sitemap><loc>https://evil.test/x.xml</loc></sitemap></sitemapindex>',
      'https://shop.test/pages.xml':
        '<urlset><url><loc>https://shop.test/faq</loc></url><url><loc>https://shop.test/</loc></url><url><loc>https://evil.test/faq</loc></url></urlset>',
      'https://shop.test/faq': FAQ_PAGE,
      'https://shop.test/': '<html lang="fr"><body>Home</body></html>',
    };
    const get = vi.fn(async (url: string | URL | Request) => {
      const page = pages[String(url)];
      return new Response(page ?? 'missing', { status: page === undefined ? 404 : 200 });
    }) as unknown as typeof fetch;
    const entries = await crawlChatFaq(get, 'https://shop.test/sitemap.xml');
    expect((get as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((call) => call[0])).toEqual([
      'https://shop.test/sitemap.xml',
      'https://shop.test/pages.xml',
      'https://shop.test/faq',
      'https://shop.test/',
    ]);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ language: 'fr', audience: 'public', source: 'https://shop.test/faq' });
    expect(entries[0]!.key).toMatch(/^[0-9a-f]{32}$/);
    expect(entries[0]!.key).not.toBe(entries[1]!.key);
    expect((await crawlChatFaq(get, 'https://shop.test/sitemap.xml'))[0]!.key).toBe(entries[0]!.key);
  });

  it('feeders are admin-only, the crawler checks its sitemap URL at creation', async () => {
    createChatCrawlFunction({ bot: 'shop', sitemapUrl: 'https://shop.test/sitemap.xml' });
    createChatKnowledgeFunction({ bot: 'shop', entries: async () => [] });
    const calls = createSupabaseHandler.mock.calls as unknown[][];
    expect(calls.map((call) => [call[0], call[3]])).toEqual([
      [CHAT_KNOWLEDGE.CRAWL_FUNCTION, 'admin'],
      [CHAT_KNOWLEDGE.FEED_FUNCTION, 'admin'],
    ]);
    expect(() => createChatCrawlFunction({ bot: 'shop', sitemapUrl: 'not a url' })).toThrow();
  });

  it("the app feeder stores the app's entries, source app", async () => {
    createChatKnowledgeFunction({
      bot: 'shop',
      entries: async () => [{ language: 'en', audience: 'public', key: 'delivery', question: 'When?', answer: '48h' }],
      now: () => now,
    });
    const handler = (createSupabaseHandler.mock.calls.at(-1) as unknown[])[2] as (
      data: object,
      ctx: { supabaseAdmin: unknown }
    ) => Promise<ChatKnowledgeRefreshResult>;
    const db = adminClient({ chatbot_releases: releases() });
    expect(await handler({}, { supabaseAdmin: db.client })).toEqual({ written: 1, unchanged: 0, deleted: 0 });
    expect(db.tables[CHAT_KNOWLEDGE.TABLE]![0]).toMatchObject({ key: 'delivery', source: 'app' });
  });
});
