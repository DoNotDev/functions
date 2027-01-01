import { describe, expect, it, vi } from 'vitest';

import { aiAdminOperations } from '../../admin/operations';
import { parseFaqPage } from '../faqSync';
import { editorEntry, harness, staff, user } from './builtinsFixture';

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

const SITEMAP = 'https://shop.test/sitemap.xml';

/** An AI whose admin function crawls the sitemap through `get`. */
const crawling = (get: typeof fetch) => harness([], {}, undefined, { faqSync: { sitemap: SITEMAP, fetch: get } });

describe('faqSync (admin function)', () => {
  it('is not a capability, exists only with a sitemap, and needs a sitemap URL', async () => {
    expect(() => aiAdminOperations({ faqSync: { sitemap: 'not a url' } })).toThrow();
    expect((await harness([]).admin(staff, 'faqSync')).status).toBe(404);
    const h = crawling(site({}));
    expect(h.ai.get('faqSync')).toBeUndefined();
    const ctx = await h.open(user);
    expect((await h.run(user, ctx, 'faqSync')).status).toBe(404);
  });

  it('the crawl: inserted, unchanged left, changed updated, vanished deleted; invalid entries fail before any write', async () => {
    let page = PAGE('en', [['Q a?', 'A a'], ['Q b?', 'A b']]);
    const get = () => site({
      'https://shop.test/sitemap.xml': '<urlset><url><loc>https://shop.test/faq</loc></url></urlset>',
      'https://shop.test/faq': page,
    });
    const h = crawling(get());
    expect((await h.admin(staff, 'faqSync')).body).toMatchObject({
      structuredContent: { crawl: { written: 2, unchanged: 0, deleted: 0 } },
    });
    page = PAGE('en', [['Q a?', 'A a changed']]);
    const again = crawling(get());
    again.stores.faqRows.push(...h.stores.faqRows);
    expect((await again.admin(staff, 'faqSync')).body).toMatchObject({
      structuredContent: { crawl: { written: 1, unchanged: 0, deleted: 1 } },
    });
  });

  it('a page that is not a sitemap fails the crawl and deletes nothing', async () => {
    const pages: Record<string, string> = {
      [SITEMAP]: '<urlset><url><loc>https://shop.test/faq</loc></url></urlset>',
      'https://shop.test/faq': PAGE('en', [['Q a?', 'A a']]),
    };
    const h = crawling(site(pages));
    await h.admin(staff, 'faqSync');
    const before = structuredClone(h.stores.faqRows);
    expect(before).toHaveLength(1);
    pages[SITEMAP] = '<!doctype html><html><body>Shop</body></html>';
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await h.admin(staff, 'faqSync')).status).toBe(500);
    expect(h.stores.faqRows).toEqual(before);
  });

  it("the crawl reads the sitemap's pages of its origin and never touches the editor's rows", async () => {
    const get = site({
      'https://shop.test/sitemap.xml': '<sitemapindex><sitemap><loc>https://shop.test/s1.xml</loc></sitemap><sitemap><loc>https://evil.test/s.xml</loc></sitemap></sitemapindex>',
      'https://shop.test/s1.xml': '<urlset><url><loc>https://shop.test/faq</loc></url><url><loc>https://evil.test/faq</loc></url></urlset>',
      'https://shop.test/faq': PAGE('fr', [['Délai ?', '<p>2 jours</p><p>en France</p>']]),
    });
    const h = crawling(get);
    h.stores.faqRows.push(editorEntry({ language: 'en', key: 'mine', question: 'Q?', answer: 'A' }));
    expect((await h.admin(staff, 'faqSync')).body).toMatchObject({
      structuredContent: { crawl: { written: 1, deleted: 0 } },
    });
    const crawled = h.stores.faqRows.find((r) => r.feeder === 'crawl')!;
    expect(crawled).toMatchObject({ language: 'fr', question: 'Délai ?', answer: '2 jours\nen France', source: 'https://shop.test/faq', permission: null });
    expect(crawled.key).toMatch(/^[0-9a-f]{32}$/);
    expect(vi.mocked(get).mock.calls.map(([u]) => String(u))).not.toContain('https://evil.test/s.xml');
    expect(h.stores.faqRows.filter((r) => r.feeder === 'editor')).toHaveLength(1);
  });

  it("an entry the admin deleted comes back as a new live row on the next crawl; the deleted one is the crawl's to drop", async () => {
    const row = { language: 'en', key: 'k1', question: 'Q?', answer: 'A', permission: null, actions: [], source: 'https://shop.test/faq', hash: 'h1' };
    const h = harness([]);
    expect(await h.stores.faq.sync('crawl', [row])).toEqual({ written: 1, unchanged: 0, deleted: 0 });
    h.stores.faqRows[0]!.status = 'deleted';
    expect(await h.stores.faq.read('en', [], 'k1')).toEqual([]);
    expect(await h.stores.faq.sync('crawl', [row])).toEqual({ written: 1, unchanged: 0, deleted: 0 });
    expect(h.stores.faqRows.map((r) => r.status)).toEqual(['deleted', 'available']);
    expect(await h.stores.faq.read('en', [], 'k1')).toEqual([{ key: 'k1', question: 'Q?', answer: 'A', actions: [] }]);
  });

  it('parses FAQPage JSON-LD and the page language; a page with questions and no lang fails', async () => {
    expect(parseFaqPage(PAGE('en', [['Q?', 'A &amp; B<br>C']]), 'u')).toEqual({ language: 'en', entries: [{ question: 'Q?', answer: 'A & B\nC' }] });
    const get = site({
      'https://shop.test/sitemap.xml': '<urlset><url><loc>https://shop.test/faq</loc></url></urlset>',
      'https://shop.test/faq': PAGE(null, [['Q?', 'A']]),
    });
    const h = crawling(get);
    expect((await h.admin(staff, 'faqSync')).status).toBe(500);
    expect(h.stores.faqRows).toEqual([]);
  });
});
