// packages/functions/src/shared/ai/builtins/__tests__/reports.test.ts
// problem: input_required lists only the caller's own purchases; another caller's purchase is
// refused; a guest gives an order number in the app's named format (checked on the server) and an
// e-mail, and gets the same answer whether the order matched or not (only a match is filed);
// it is a write (summary: key required). bug: the routed message, page and appVersion are the
// client's fills. A filed report whose mail fails is logged, the call still succeeds.
// contact: mailto is a browser button; the form files and mails (visitor text escaped).
// reportReply (the admin function, not a capability): mails the author and records the reply.
// problem's reason is required (the framework's, or the app's map: picked, overridden, added;
// stored and mailed); `photos: true` takes photos from
// signed-in callers only (files: ai_reports, the upload_required round, the stored files on the
// report, their names in the mail), and cannot be combined with findGuestOrder.

import { describe, expect, it, vi } from 'vitest';

import { AI_PROBLEM_PHOTOS } from '@donotdev/core/server';

import { logger } from '../../../logger';
import { runCapability } from '../../capabilities/run';
import { capabilityCard, listFor } from '../../capabilities/list';
import { createTexts } from '../../capabilities/translate';
import { bug } from '../bug';
import { contact } from '../contact';
import { problem, PROBLEM_REASONS } from '../problem';
import { fakeMail, frameworkTexts, guest, harness, now, other, staff, t, user } from './builtinsFixture';

const PURCHASES: Record<string, { value: string; title: string }[]> = {
  u1: [{ value: 'o1', title: 'Order KB-001' }, { value: 'o2', title: 'Order KB-002' }],
  u2: [{ value: 'o9', title: 'Order KB-009' }],
};

function problemAI(withGuests = true) {
  const m = fakeMail();
  const findGuestOrder = vi.fn(async (n: string, e: string) => (n === 'KB-123' && e === 'ann@x.test' ? 'o7' : null));
  const purchases = vi.fn(async (caller: { sub: string | null }) => PURCHASES[caller.sub ?? ''] ?? []);
  const cap = problem({
    purchases,
    notify: m.mail,
    ...(withGuests ? { findGuestOrder, orderNumberFormat: 'orderNumber' } : {}),
  });
  return { h: harness([cap]), m, findGuestOrder, purchases };
}

describe('problem built-in', () => {
  it('is a write: no key, 400 (the store shows the summary and [Envoyer] first)', async () => {
    const { h } = problemAI();
    expect(h.ai.get('problem')!.spec.annotations.readOnlyHint).toBe(false);
    const ctx = await h.open(user);
    expect((await h.run(user, ctx, 'problem', { reason: 'damaged', text: 'broken' }, { key: null })).status).toBe(400);
  });

  it("asks for a purchase among the caller's own only, then files the chosen one", async () => {
    const { h, m } = problemAI();
    const ctx = await h.open(user);
    const asked = await h.run(user, ctx, 'problem', { reason: 'damaged', text: 'broken' });
    expect(asked.body).toMatchObject({
      resultType: 'input_required',
      inputRequests: {
        purchase: {
          params: {
            message: t('capability.problem.ask.purchase'),
            requestedSchema: {
              properties: { purchase: { oneOf: [{ const: 'o1', title: 'Order KB-001' }, { const: 'o2', title: 'Order KB-002' }] } },
              required: ['purchase'],
            },
          },
        },
      },
    });
    expect(JSON.stringify(asked.body)).not.toContain('o9');
    const done = await h.run(user, ctx, 'problem', { reason: 'damaged', text: 'broken', purchase: 'o2' });
    expect(done.body).toMatchObject({ resultType: 'complete', structuredContent: { received: true } });
    expect(h.stores.reportRows).toMatchObject([{ kind: 'problem', sub: 'u1', purchase: 'o2', reason: 'damaged', text: 'broken' }]);
    expect(m.sent).toHaveLength(1);
  });

  it("refuses another caller's purchase (hostile client), files nothing", async () => {
    const { h, m } = problemAI();
    const ctx = await h.open(user);
    const res = await h.run(user, ctx, 'problem', { reason: 'damaged', text: 'broken', purchase: 'o9' });
    expect(res.body).toMatchObject({ isError: true, issues: [{ path: 'purchase', message: t('capability.problem.unknown') }] });
    expect(h.stores.reportRows).toHaveLength(0);
    expect(m.sent).toHaveLength(0);
  });

  it('a caller with no purchase is told so', async () => {
    const { h } = problemAI(false);
    const ctx = await h.open(guest);
    expect((await h.run(guest, ctx, 'problem', { reason: 'damaged', text: 'broken' })).body).toMatchObject({
      isError: true,
      issues: [{ message: t('capability.problem.none') }],
    });
  });

  it('a guest is asked for an order number in the named format and the purchase e-mail', async () => {
    const { h } = problemAI();
    const ctx = await h.open(guest);
    expect((await h.run(guest, ctx, 'problem', { reason: 'damaged', text: 'broken' })).body).toMatchObject({
      resultType: 'input_required',
      inputRequests: {
        guest: {
          params: {
            requestedSchema: {
              properties: { orderNumber: { type: 'string', format: 'orderNumber' }, email: { format: 'email' } },
              required: ['orderNumber', 'email'],
            },
          },
        },
      },
    });
    const bad = await h.run(guest, ctx, 'problem', { reason: 'damaged', text: 'broken', orderNumber: 'nope', email: 'ann@x.test' });
    expect(bad.body).toMatchObject({ isError: true, issues: [{ path: 'orderNumber' }] });
  });

  it('a guest gets the same answer whether the order matched or not; only a match is filed', async () => {
    const { h, m } = problemAI();
    const ctx = await h.open(guest);
    const strip = (body: unknown) => {
      const { _meta, ...rest } = body as { _meta?: unknown };
      return rest;
    };
    const matched = await h.run(guest, ctx, 'problem', { reason: 'damaged', text: 'broken', orderNumber: 'KB-123', email: 'ann@x.test' });
    const unmatched = await h.run(guest, ctx, 'problem', { reason: 'damaged', text: 'broken', orderNumber: 'KB-124', email: 'ann@x.test' });
    const wrongMail = await h.run(guest, ctx, 'problem', { reason: 'damaged', text: 'broken', orderNumber: 'KB-123', email: 'bob@x.test' });
    expect(matched.status).toBe(200);
    expect(strip(unmatched.body)).toEqual(strip(matched.body));
    expect(strip(wrongMail.body)).toEqual(strip(matched.body));
    expect(h.stores.reportRows).toMatchObject([{ purchase: 'o7', email: 'ann@x.test', sub: null }]);
    expect(m.sent).toHaveLength(1);
  });

  it('refuses findGuestOrder without a named format; the format must be declared', () => {
    expect(() => problem({ purchases: async () => [], notify: fakeMail().mail, findGuestOrder: async () => null })).toThrow(/orderNumberFormat/);
    const cap = problem({ purchases: async () => [], notify: fakeMail().mail, findGuestOrder: async () => null, orderNumberFormat: 'ref' });
    expect(() => harness([cap])).toThrow(/format "ref", not declared/);
  });
});

describe('problem reason', () => {
  it('is required and one of the reasons; it is stored on the report (signed-in and guest)', async () => {
    const { h } = problemAI();
    const ctx = await h.open(user);
    for (const bad of [{ text: 'broken', purchase: 'o1' }, { reason: 'nope', text: 'broken', purchase: 'o1' }]) {
      const res = await h.run(user, ctx, 'problem', bad);
      expect(res.body).toMatchObject({ isError: true, issues: [{ path: 'reason' }] });
    }
    expect(h.stores.reportRows).toHaveLength(0);
    for (const reason of Object.keys(PROBLEM_REASONS)) {
      await h.run(user, ctx, 'problem', { reason, text: 'x', purchase: 'o1' });
    }
    expect(h.stores.reportRows.map((r) => r.reason)).toEqual(Object.keys(PROBLEM_REASONS));
    const visitor = await h.open(guest);
    await h.run(guest, visitor, 'problem', { reason: 'return', text: 'x', orderNumber: 'KB-123', email: 'ann@x.test' });
    expect(h.stores.reportRows.at(-1)).toMatchObject({ sub: null, reason: 'return' });
  });

  it('the report mail starts with the reason as its text', async () => {
    const { h, m } = problemAI();
    const ctx = await h.open(user);
    await h.run(user, ctx, 'problem', { reason: 'wrongItem', text: 'broken', purchase: 'o1' });
    expect(m.sent[0]!.html).toContain(t('capability.problem.input.reason.options.wrongItem'));
    expect(m.sent[0]!.html).toContain(t('capability.report.field.reason'));
    expect(m.sent[0]!.html).not.toContain(t('capability.report.field.photos'));
  });
});

describe("problem's questions (asks)", () => {
  const choices = [
    { value: 'o1', title: 'KB-001', items: [{ value: 'l1', title: 'Toner x 2' }, { value: 'l2', title: 'Balm x 1' }] },
    { value: 'o2', title: 'KB-002', items: [{ value: 'l9', title: 'Mask x 1' }] },
  ];
  const shop = () => {
    const m = fakeMail();
    return { m, h: harness([problem({ purchases: async (caller) => (caller.sub === 'u1' ? choices : []), notify: m.mail })]) };
  };
  const cardFor = async (h: ReturnType<typeof harness>, identity: typeof user) => {
    const res = await listFor(h.ai, { contextId: null, language: 'en' }, identity, {
      stores: h.stores, platform: null, frameworkTexts, jev: h.jev, spend: h.spend, now,
    });
    const { capabilities } = res.body as unknown as { capabilities: { name: string; inputSchema: { properties: Record<string, Record<string, unknown>>; required: string[] } }[] };
    return capabilities.find((c) => c.name === 'problem')!.inputSchema;
  };
  const when = (schema: { properties: Record<string, Record<string, unknown>> }, field: string) => schema.properties[field]!['x-required-when'];

  it("the caller's card asks the purchase first, then why, then that purchase's items, then the words, required by « other » only", async () => {
    const schema = await cardFor(shop().h, user);
    expect(Object.keys(schema.properties)).toEqual(['purchase', 'reason', 'items', 'text']);
    expect(schema.required).toEqual(expect.arrayContaining(['purchase', 'reason', 'items']));
    expect(schema.required).not.toContain('text');
    expect(when(schema, 'text')).toEqual({ reason: ['other'] });
    expect(schema.properties.purchase).toMatchObject({
      oneOf: [{ const: 'o1', title: 'KB-001' }, { const: 'o2', title: 'KB-002' }],
    });
    expect(schema.properties.items).toMatchObject({
      'x-when': { reason: ['missing', 'damaged', 'wrongItem', 'return'] },
      items: { anyOf: [{ const: 'l1', 'x-when': { purchase: ['o1'] } }, { const: 'l2' }, { const: 'l9', 'x-when': { purchase: ['o2'] } }] },
    });
  });

  it("reminds the purchase's tracking under a reason it may answer, the report sent all the same", async () => {
    const m = fakeMail();
    const link = { title: 'Track the parcel · 6A123', url: 'https://track.test/6A123' };
    const h = harness([
      problem({ purchases: async () => [{ ...choices[0]!, tracking: [link] }, choices[1]!], notify: m.mail }),
    ]);
    const schema = await cardFor(h, user);
    expect(schema.properties.reason!['x-links']).toEqual([{ ...link, 'x-when': { purchase: ['o1'], reason: ['delivery'] } }]);
    const ctx = await h.open(user);
    await h.run(user, ctx, 'problem', { purchase: 'o1', reason: 'delivery' });
    expect(h.stores.reportRows).toMatchObject([{ reason: 'delivery' }]);
    // no parcel tracked: nothing to remind
    expect((await cardFor(shop().h, user)).properties.reason).not.toHaveProperty('x-links');
  });

  it("offers the app's reasons: picked, overridden and added, each with what it asks, in its words", async () => {
    const m = fakeMail();
    const reasons = { delivery: PROBLEM_REASONS.delivery, damaged: { photos: true }, allergy: { items: true } };
    const h = harness(
      [problem({ purchases: async () => choices, notify: m.mail, photos: true, reasons })],
      { messages: { en: { 'capability.problem.input.reason.options.allergy': 'A skin reaction' } } }
    );
    const { properties } = await cardFor(h, user);
    expect(properties.reason!.oneOf).toEqual([
      { const: 'delivery', title: t('capability.problem.input.reason.options.delivery') },
      { const: 'damaged', title: t('capability.problem.input.reason.options.damaged') },
      { const: 'allergy', title: 'A skin reaction' },
    ]);
    expect(properties.items!['x-when']).toEqual({ reason: ['allergy'] });
    expect(properties.photos!['x-when']).toEqual({ reason: ['damaged'] });
    const ctx = await h.open(user);
    const call = (reason: string) => h.run(user, ctx, 'problem', { purchase: 'o1', reason, text: 'red skin' });
    // a framework reason the app left out is refused like any unknown one
    expect((await call('return')).body).toMatchObject({ isError: true, issues: [{ path: 'reason' }] });
    await call('allergy');
    expect(h.stores.reportRows).toMatchObject([{ reason: 'allergy' }]);
    expect(m.sent[0]!.html).toContain('A skin reaction');
  });

  it('is asked as one form; without words the report is its reason, « other » needs them', async () => {
    const { h, m } = shop();
    expect(h.ai.get('problem')!.spec.form).toBe(true);
    const ctx = await h.open(user);
    expect((await h.run(user, ctx, 'problem', { purchase: 'o1', reason: 'other' })).body).toMatchObject({
      isError: true,
      issues: [{ path: 'text', message: t('capability.problem.textRequired') }],
    });
    expect(h.stores.reportRows).toHaveLength(0);
    await h.run(user, ctx, 'problem', { purchase: 'o1', reason: 'delivery' });
    const title = t('capability.problem.input.reason.options.delivery');
    expect(h.stores.reportRows).toMatchObject([{ reason: 'delivery', text: title }]);
    expect(m.sent[0]!.html).toContain(title);
  });

  it("a purchase's detail, in the caller's language, is shown after its title; the report keeps the title alone", async () => {
    const m = fakeMail();
    const purchases = async (_caller: unknown, _platform: unknown, language: string) => [{ value: 'o1', title: 'KB-001', detail: `16/12 ${language}` }];
    const h = harness([problem({ purchases, notify: m.mail })]);
    const { properties } = await cardFor(h, user);
    expect(properties.purchase).toMatchObject({ oneOf: [{ const: 'o1', title: 'KB-001 · 16/12 en' }] });
    await h.run(user, await h.open(user), 'problem', { purchase: 'o1', reason: 'delivery' });
    expect(h.stores.reportRows).toMatchObject([{ purchase: 'o1', purchaseTitle: 'KB-001' }]);
  });

  it('refuses no reason at all, and a name that is not an identifier', () => {
    const withReasons = (reasons: Record<string, object>) => () =>
      problem({ purchases: async () => [], notify: fakeMail().mail, reasons });
    expect(withReasons({})).toThrow(/reasons is empty/);
    expect(withReasons({ 'skin.reaction': {} })).toThrow(/reason "skin.reaction" must match/);
  });

  it("another caller's card holds none of it", async () => {
    const schema = await cardFor(shop().h, other);
    expect(schema.required).not.toContain('purchase');
    expect(JSON.stringify(schema)).not.toContain('o1');
  });

  it("files the purchase's and the items' titles and mails them; another purchase's item is refused", async () => {
    const { h, m } = shop();
    const ctx = await h.open(user);
    const call = (items: string[]) => h.run(user, ctx, 'problem', { purchase: 'o1', reason: 'missing', items, text: 'gone' });
    expect((await call(['l1', 'l9'])).body).toMatchObject({ isError: true, issues: [{ path: 'items', message: t('capability.problem.unknownItem') }] });
    expect(h.stores.reportRows).toHaveLength(0);
    await call(['l1', 'l2']);
    expect(h.stores.reportRows).toMatchObject([{ purchase: 'o1', purchaseTitle: 'KB-001', items: 'Toner x 2\nBalm x 1' }]);
    expect(m.sent[0]!.html).toContain('KB-001');
    expect(m.sent[0]!.html).toContain('Toner x 2<br>Balm x 1');
  });
});

describe('problem photos', () => {
  const photoCap = (extra: Record<string, unknown> = {}) => {
    const m = fakeMail();
    const purchases = async (caller: { sub: string | null }) => PURCHASES[caller.sub ?? ''] ?? [];
    return { m, h: harness([problem({ purchases, notify: m.mail, photos: true, ...extra })]) };
  };
  const photo = (id: string) => ({ id, name: `${id}.jpg`, mimeType: 'image/jpeg', size: 10 });

  it('takes photos into ai_reports, up to the limit; without the option there is no files and no photos field', () => {
    const { h } = photoCap();
    const spec = h.ai.get('problem')!.spec;
    expect(spec.files).toMatchObject({ folder: 'ai_reports', fields: { photos: { multiple: true, max: AI_PROBLEM_PHOTOS.maxFiles } } });
    const plain = harness([problem({ purchases: async () => [], notify: fakeMail().mail })]).ai.get('problem')!.spec;
    expect(plain.files).toBeUndefined();
    expect(Object.keys((plain.inputJson as { properties: object }).properties)).not.toContain('photos');
  });

  it('is for signed-in callers: refused with findGuestOrder', () => {
    expect(() =>
      problem({ purchases: async () => [], notify: fakeMail().mail, photos: true, findGuestOrder: async () => null, orderNumberFormat: 'orderNumber' })
    ).toThrow(/photos are for signed-in callers/);
  });

  it('upload_required, then the same call with the state files the report with the stored photos and mails their names', async () => {
    const { h, m } = photoCap();
    const ctx = await h.open(user);
    // the framework's texts plus the chat's `chatbot.*` one (a missing upload)
    const texts = (language: string) => {
      const base = frameworkTexts(language);
      return base && { ...base, 'capability.files.failed': 'File failed' };
    };
    const call = (args: Record<string, unknown>, requestState?: string) =>
      runCapability(
        h.ai,
        {
          name: 'problem',
          body: { contextId: ctx, language: 'en', arguments: args, ...(requestState ? { requestState } : {}) },
          idempotencyKey: 'k-photos',
          identity: user,
          channel: 'http',
        },
        { stores: h.stores, platform: null, frameworkTexts: texts, jev: h.jev, spend: h.spend, now }
      );
    const args = { reason: 'damaged', text: 'broken', purchase: 'o1', photos: [photo('a'), photo('b')] };
    const first = await call(args);
    expect(first.body).toMatchObject({ resultType: 'upload_required', uploads: [{ fileId: 'a' }, { fileId: 'b' }] });
    expect(h.stores.reportRows).toHaveLength(0);
    const { uploads, requestState } = first.body as unknown as { uploads: { fileId: string; url: string }[]; requestState: string };
    for (const target of uploads)
      h.stores.fileRows.set(target.url.replace('memory://upload/', ''), { mimeType: 'image/jpeg', bytes: new Uint8Array(10) });
    const done = await call(args, requestState);
    expect(done.body).toMatchObject({ resultType: 'complete', structuredContent: { received: true } });
    const [report] = h.stores.reportRows;
    expect(report!.photos).toMatchObject([
      { private: true, filename: 'a.jpg', mimeType: 'image/jpeg', size: 10 },
      { private: true, filename: 'b.jpg', mimeType: 'image/jpeg', size: 10 },
    ]);
    expect(report!.photos.every((p) => p.path.startsWith('ai_reports/u1/'))).toBe(true);
    expect(m.sent[0]!.html).toContain(t('capability.report.field.photos'));
    expect(m.sent[0]!.html).toContain('a.jpg<br>b.jpg');
  });

  it('a guest cannot send photos', async () => {
    const { h } = photoCap();
    const ctx = await h.open(guest);
    const res = await h.run(guest, ctx, 'problem', { reason: 'damaged', text: 'broken', photos: [photo('a')] });
    expect(res.status).toBe(403);
    expect(h.stores.reportRows).toHaveLength(0);
  });
});

describe('bug built-in', () => {
  it('the routed message, page and appVersion are client fills; the report carries them', async () => {
    const m = fakeMail();
    const h = harness([bug({ notify: m.mail })]);
    const texts = await createTexts('en', 'en', { framework: () => ({ 'capability.bug.title': 'Bug' }) });
    expect(capabilityCard(h.ai.get('bug')!.spec, texts).fill).toEqual({ text: 'message', page: 'page', appVersion: 'appVersion' });
    const ctx = await h.open(user);
    const res = await h.run(user, ctx, 'bug', { text: 'button dead', page: '/cart', appVersion: '1.2.3' });
    expect(res.body).toMatchObject({ structuredContent: { received: true } });
    expect(h.stores.reportRows).toMatchObject([{ kind: 'bug', page: '/cart', appVersion: '1.2.3' }]);
    expect(m.sent[0]).toMatchObject({ to: 'team@shop.test', from: 'bot@shop.test' });
  });
});

describe('report text from the routed message', () => {
  it('problem takes the typed message as its text; the contact form is a button only, never routed', () => {
    const h = harness([
      problem({ purchases: async () => [], notify: fakeMail().mail }),
      contact({ channel: 'form', notify: fakeMail().mail }),
    ]);
    expect(h.ai.get('problem')!.spec.fill).toEqual({ text: 'message' });
    expect(h.ai.get('contact')!.spec.fill).toEqual({});
    expect(h.ai.get('contact')!.spec.offeredOn).toEqual(['button']);
  });
});

describe('a filed report whose mail fails', () => {
  it('is logged with its report id; the call completes with the report stored', async () => {
    const failed = vi.spyOn(logger, 'error').mockResolvedValue(undefined);
    const down = new Error('provider down');
    for (const mail of [
      { email: { send: vi.fn(async () => { throw down; }) }, addresses: { from: 'bot@shop.test', to: 'team@shop.test' } },
      { email: fakeMail().email, addresses: async () => { throw down; } },
    ]) {
      const h = harness([bug({ notify: mail })]);
      const ctx = await h.open(user);
      const res = await h.run(user, ctx, 'bug', { text: 'button dead', page: '/cart' });
      expect(res).toMatchObject({ status: 200, body: { resultType: 'complete', structuredContent: { received: true } } });
      const [report] = h.stores.reportRows;
      expect(report).toMatchObject({ kind: 'bug', text: 'button dead' });
      expect(failed).toHaveBeenLastCalledWith(expect.any(String), { reportId: report!.reportId, error: down });
    }
    failed.mockRestore();
  });
});

describe('report mail addresses', () => {
  it('a function is resolved with the platform at each send, so a settings edit applies to the next report', async () => {
    const m = fakeMail();
    const settings = { to: 'first@shop.test' };
    const addresses = vi.fn(async (_platform: unknown) => ({ from: 'bot@shop.test', to: settings.to }));
    const h = harness([bug({ notify: { email: m.email, addresses } })]);
    const ctx = await h.open(user);
    await h.run(user, ctx, 'bug', { text: 'one', page: '/cart' });
    settings.to = 'second@shop.test';
    await h.run(user, ctx, 'bug', { text: 'two', page: '/cart' });
    expect(addresses).toHaveBeenCalledTimes(2);
    expect(addresses).toHaveBeenCalledWith(null);
    expect(m.sent.map((mail) => mail.to)).toEqual(['first@shop.test', 'second@shop.test']);
  });
});

describe('contact built-in', () => {
  it('mailto is a browser capability: a button, never a server path', () => {
    const cap = contact({ channel: 'mailto' });
    expect(cap.browser).toBe(true);
    expect(cap.spec.handler).toBeUndefined();
  });

  it('the form files a report and mails it, visitor text escaped, reply-to the visitor', async () => {
    const m = fakeMail();
    const h = harness([contact({ channel: 'form', notify: m.mail })]);
    const ctx = await h.open(guest);
    await h.run(guest, ctx, 'contact', { email: 'ann@x.test', text: '<b>hi</b>' });
    expect(h.stores.reportRows).toMatchObject([{ kind: 'contact', email: 'ann@x.test', text: '<b>hi</b>' }]);
    expect(m.sent[0]!.html).toContain('&#60;b&#62;hi&#60;/b&#62;');
    expect(m.sent[0]!.html).not.toContain('<b>hi');
    expect(m.sent[0]).toMatchObject({ replyTo: 'ann@x.test', subject: 'New report: Contact us' });
  });
});

describe('reportReply (admin function)', () => {
  async function setup(address?: (sub: string) => Promise<string | null>) {
    const m = fakeMail();
    const h = harness(
      [contact({ channel: 'form', notify: m.mail }), bug({ notify: m.mail })],
      {},
      undefined,
      {
        reportReply: {
          mail: { email: m.email, addresses: async () => ({ from: 'team@shop.test', to: 'unused@shop.test' }) },
          ...(address ? { address } : {}),
        },
      }
    );
    const visitor = await h.open(guest);
    await h.run(guest, visitor, 'contact', { email: 'ann@x.test', text: 'hello' });
    const member = await h.open(user);
    await h.run(user, member, 'bug', { text: 'dead', page: '/' });
    const [mailed, unaddressed] = h.stores.reportRows;
    return { h, m, mailed: mailed!, unaddressed: unaddressed! };
  }

  it('is not a capability: the ai function knows no such path', async () => {
    const { h, mailed } = await setup();
    expect(h.ai.get('reportReply')).toBeUndefined();
    for (const who of [guest, user, other]) {
      const ctx = await h.open(who);
      expect((await h.run(who, ctx, 'reportReply', { reportId: mailed.reportId, text: 'hi' })).status).toBe(404);
    }
  });

  it('an app that says nothing of report mail has no reportReply operation', async () => {
    const h = harness([]);
    expect((await h.admin(staff, 'reportReply', { reportId: 'r', text: 'x' })).status).toBe(404);
  });

  it("mails the author and records the reply; unknown report, or no address, sends nothing", async () => {
    const { h, m, mailed, unaddressed } = await setup();
    const before = m.sent.length;
    expect((await h.admin(staff, 'reportReply', { reportId: mailed.reportId, text: 'Sorry & thanks' })).body).toMatchObject({
      structuredContent: { replied: true },
    });
    expect(m.sent[before]).toMatchObject({ to: 'ann@x.test', subject: t('capability.reportReply.subject'), html: '<p>Sorry &#38; thanks</p>' });
    expect(h.stores.reportRows[0]).toMatchObject({ status: 'replied', reply: 'Sorry & thanks' });
    expect((await h.admin(staff, 'reportReply', { reportId: 'nope', text: 'x' })).body).toMatchObject({ isError: true });
    expect((await h.admin(staff, 'reportReply', { reportId: unaddressed.reportId, text: 'x' })).body).toMatchObject({
      issues: [{ message: t('capability.reportReply.noAddress') }],
    });
    expect(m.sent).toHaveLength(before + 1);
  });

  it("reaches a signed-in author through the app's address", async () => {
    const { h, m, unaddressed } = await setup(async (sub) => (sub === 'u1' ? 'u1@x.test' : null));
    await h.admin(staff, 'reportReply', { reportId: unaddressed.reportId, text: 'fixed' });
    expect(m.sent.at(-1)).toMatchObject({ to: 'u1@x.test' });
  });
});
