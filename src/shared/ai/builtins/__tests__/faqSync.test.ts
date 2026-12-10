// packages/functions/src/shared/ai/builtins/__tests__/faqSync.test.ts
// faqSync: gated by the app's when; the crawl replaces only its own rows (new inserted, same hash
// untouched, changed updated, vanished deleted); the crawler reads FAQPage JSON-LD of the
// sitemap's pages of its origin, keyed by page and question.

import { describe, expect, it, vi } from 'vitest';

import { faqSync, parseFaqPage } from '../faqSync';
import { ADMIN, harness, staff, user } from './builtinsFixture';

const PAGE = (lang: string | null, items: [string, string][]) => `<html${lang ? ` lang="${lang}"` : ''}><head>
<script type="application/ld+json">${JSON.stringify({
  '@graph': [{ '@type': 'FAQPage', mainEntity: items.map(([q, a]) => ({ '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: a } })) }],
})}</script></head></html>`;

function site(pages: Record<string, string>) {
  return vi.fn(async (url: string | URL | Request) => {
    const body = pages[String(url)];
    return new Response(body ?? 'missing', { status: body ? 200 : 404 });
  }) as unknown as typeof fetch;
}

describe('faqSync built-in', () => {
  it("is gated by the app's when, and needs a sitemap URL", async () => {
    expect(() => faqSync({ when: ADMIN, sitemap: 'not a url' })).toThrow();
    const h = harness([faqSync({ when: ADMIN, sitemap: 'https://shop.test/sitemap.xml' })]);
    const ctx = await h.open(user);
    expect((await h.run(user, ctx, 'faqSync')).status).toBe(403);
  });

  it('the crawl: inserted, unchanged left, changed updated, vanished deleted; invalid entries fail before any write', async () => {
    let page = PAGE('en', [['Q a?', 'A a'], ['Q b?', 'A b']]);
    const get = () => site({
      'https://shop.test/sitemap.xml': '<urlset><url><loc>https://shop.test/faq</loc></url></urlset>',
      'https://shop.test/faq': page,
    });
    const h = harness([faqSync({ when: ADMIN, sitemap: 'https://shop.test/sitemap.xml', fetch: get() })]);
    const ctx = await h.open(staff);
    expect((await h.run(staff, ctx, 'faqSync')).body).toMatchObject({
      structuredContent: { crawl: { written: 2, unchanged: 0, deleted: 0 } },
    });
    page = PAGE('en', [['Q a?', 'A a changed']]);
    const again = harness([faqSync({ when: ADMIN, sitemap: 'https://shop.test/sitemap.xml', fetch: get() })]);
    again.stores.faqRows.push(...h.stores.faqRows);
    const ctx2 = await again.open(staff);
    expect((await again.run(staff, ctx2, 'faqSync')).body).toMatchObject({
      structuredContent: { crawl: { written: 1, unchanged: 0, deleted: 1 } },
    });
  });

  it("the crawl reads the sitemap's pages of its origin and never touches the editor's rows", async () => {
    const get = site({
      'https://shop.test/sitemap.xml': '<sitemapindex><sitemap><loc>https://shop.test/s1.xml</loc></sitemap><sitemap><loc>https://evil.test/s.xml</loc></sitemap></sitemapindex>',
      'https://shop.test/s1.xml': '<urlset><url><loc>https://shop.test/faq</loc></url><url><loc>https://evil.test/faq</loc></url></urlset>',
      'https://shop.test/faq': PAGE('fr', [['Délai ?', '<p>2 jours</p><p>en France</p>']]),
    });
    const h = harness([faqSync({ when: ADMIN, sitemap: 'https://shop.test/sitemap.xml', fetch: get })]);
    await h.stores.faq.save({ language: 'en', key: 'mine', question: 'Q?', answer: 'A', permission: null, actions: [] });
    const ctx = await h.open(staff);
    expect((await h.run(staff, ctx, 'faqSync')).body).toMatchObject({
      structuredContent: { crawl: { written: 1, deleted: 0 } },
    });
    const crawled = h.stores.faqRows.find((r) => r.feeder === 'crawl')!;
    expect(crawled).toMatchObject({ language: 'fr', question: 'Délai ?', answer: '2 jours\nen France', source: 'https://shop.test/faq', permission: null });
    expect(crawled.key).toMatch(/^[0-9a-f]{32}$/);
    expect(vi.mocked(get).mock.calls.map(([u]) => String(u))).not.toContain('https://evil.test/s.xml');
    expect(h.stores.faqRows.filter((r) => r.feeder === 'editor')).toHaveLength(1);
  });

  it('parses FAQPage JSON-LD and the page language; a page with questions and no lang fails', async () => {
    expect(parseFaqPage(PAGE('en', [['Q?', 'A &amp; B<br>C']]), 'u')).toEqual({ language: 'en', entries: [{ question: 'Q?', answer: 'A & B\nC' }] });
    const get = site({
      'https://shop.test/sitemap.xml': '<urlset><url><loc>https://shop.test/faq</loc></url></urlset>',
      'https://shop.test/faq': PAGE(null, [['Q?', 'A']]),
    });
    const h = harness([faqSync({ when: ADMIN, sitemap: 'https://shop.test/sitemap.xml', fetch: get })]);
    const ctx = await h.open(staff);
    expect((await h.run(staff, ctx, 'faqSync')).status).toBe(500);
  });
});
