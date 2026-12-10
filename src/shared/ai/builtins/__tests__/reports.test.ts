// packages/functions/src/shared/ai/builtins/__tests__/reports.test.ts
// problem: input_required lists only the caller's own purchases; another caller's purchase is
// refused; a guest gives an order number in the app's named format (checked on the server) and an
// e-mail, and gets the same answer whether the order matched or not (only a match is filed);
// it is a write (summary: key required). bug: the routed message, page and appVersion are the
// client's fills. A filed report whose mail fails is logged, the call still succeeds.
// contact: mailto is a browser button; the form files and mails (visitor text escaped).
// reportReply: gated by the app's when; mails the author and records the reply.

import { describe, expect, it, vi } from 'vitest';

import { logger } from '../../../logger';
import { capabilityCard } from '../../capabilities/list';
import { createTexts } from '../../capabilities/translate';
import { bug } from '../bug';
import { contact } from '../contact';
import { problem } from '../problem';
import { reportReply } from '../reportReply';
import { ADMIN, fakeMail, guest, harness, other, staff, t, user } from './builtinsFixture';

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
    expect((await h.run(user, ctx, 'problem', { text: 'broken' }, { key: null })).status).toBe(400);
  });

  it("asks for a purchase among the caller's own only, then files the chosen one", async () => {
    const { h, m } = problemAI();
    const ctx = await h.open(user);
    const asked = await h.run(user, ctx, 'problem', { text: 'broken' });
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
    const done = await h.run(user, ctx, 'problem', { text: 'broken', purchase: 'o2' });
    expect(done.body).toMatchObject({ resultType: 'complete', structuredContent: { received: true } });
    expect(h.stores.reportRows).toMatchObject([{ kind: 'problem', sub: 'u1', purchase: 'o2', text: 'broken' }]);
    expect(m.sent).toHaveLength(1);
  });

  it("refuses another caller's purchase (hostile client), files nothing", async () => {
    const { h, m } = problemAI();
    const ctx = await h.open(user);
    const res = await h.run(user, ctx, 'problem', { text: 'broken', purchase: 'o9' });
    expect(res.body).toMatchObject({ isError: true, issues: [{ path: 'purchase', message: t('capability.problem.unknown') }] });
    expect(h.stores.reportRows).toHaveLength(0);
    expect(m.sent).toHaveLength(0);
  });

  it('a caller with no purchase is told so', async () => {
    const { h } = problemAI(false);
    const ctx = await h.open(guest);
    expect((await h.run(guest, ctx, 'problem', { text: 'broken' })).body).toMatchObject({
      isError: true,
      issues: [{ message: t('capability.problem.none') }],
    });
  });

  it('a guest is asked for an order number in the named format and the purchase e-mail', async () => {
    const { h } = problemAI();
    const ctx = await h.open(guest);
    expect((await h.run(guest, ctx, 'problem', { text: 'broken' })).body).toMatchObject({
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
    const bad = await h.run(guest, ctx, 'problem', { text: 'broken', orderNumber: 'nope', email: 'ann@x.test' });
    expect(bad.body).toMatchObject({ isError: true, issues: [{ path: 'orderNumber' }] });
  });

  it('a guest gets the same answer whether the order matched or not; only a match is filed', async () => {
    const { h, m } = problemAI();
    const ctx = await h.open(guest);
    const strip = (body: unknown) => {
      const { _meta, ...rest } = body as { _meta?: unknown };
      return rest;
    };
    const matched = await h.run(guest, ctx, 'problem', { text: 'broken', orderNumber: 'KB-123', email: 'ann@x.test' });
    const unmatched = await h.run(guest, ctx, 'problem', { text: 'broken', orderNumber: 'KB-124', email: 'ann@x.test' });
    const wrongMail = await h.run(guest, ctx, 'problem', { text: 'broken', orderNumber: 'KB-123', email: 'bob@x.test' });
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
  it('problem and the contact form take the typed message as their text', () => {
    const h = harness([
      problem({ purchases: async () => [], notify: fakeMail().mail }),
      contact({ channel: 'form', notify: fakeMail().mail }),
    ]);
    expect(h.ai.get('problem')!.spec.fill).toEqual({ text: 'message' });
    expect(h.ai.get('contact')!.spec.fill).toEqual({ text: 'message' });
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

describe('reportReply built-in', () => {
  async function setup(address?: (sub: string) => Promise<string | null>) {
    const m = fakeMail();
    const h = harness([
      contact({ channel: 'form', notify: m.mail }),
      bug({ notify: m.mail }),
      reportReply({ when: ADMIN, mail: { email: m.email, addresses: async () => ({ from: 'team@shop.test', to: 'unused@shop.test' }) }, ...(address ? { address } : {}) }),
    ]);
    const visitor = await h.open(guest);
    await h.run(guest, visitor, 'contact', { email: 'ann@x.test', text: 'hello' });
    const member = await h.open(user);
    await h.run(user, member, 'bug', { text: 'dead', page: '/' });
    const [mailed, unaddressed] = h.stores.reportRows;
    return { h, m, mailed: mailed!, unaddressed: unaddressed! };
  }

  it("is gated by the app's when", async () => {
    const { h, mailed } = await setup();
    for (const who of [guest, user, other]) {
      const ctx = await h.open(who);
      expect((await h.run(who, ctx, 'reportReply', { reportId: mailed.reportId, text: 'hi' })).status).toBe(403);
    }
  });

  it("mails the author and records the reply; unknown report, or no address, sends nothing", async () => {
    const { h, m, mailed, unaddressed } = await setup();
    const ctx = await h.open(staff);
    const before = m.sent.length;
    expect((await h.run(staff, ctx, 'reportReply', { reportId: mailed.reportId, text: 'Sorry & thanks' })).body).toMatchObject({
      structuredContent: { replied: true },
    });
    expect(m.sent[before]).toMatchObject({ to: 'ann@x.test', subject: t('capability.reportReply.subject'), html: '<p>Sorry &#38; thanks</p>' });
    expect(h.stores.reportRows[0]).toMatchObject({ status: 'replied', reply: 'Sorry & thanks' });
    expect((await h.run(staff, ctx, 'reportReply', { reportId: 'nope', text: 'x' })).body).toMatchObject({ isError: true });
    expect((await h.run(staff, ctx, 'reportReply', { reportId: unaddressed.reportId, text: 'x' })).body).toMatchObject({
      issues: [{ message: t('capability.reportReply.noAddress') }],
    });
    expect(m.sent).toHaveLength(before + 1);
  });

  it("reaches a signed-in author through the app's address", async () => {
    const { h, m, unaddressed } = await setup(async (sub) => (sub === 'u1' ? 'u1@x.test' : null));
    const ctx = await h.open(staff);
    await h.run(staff, ctx, 'reportReply', { reportId: unaddressed.reportId, text: 'fixed' });
    expect(m.sent.at(-1)).toMatchObject({ to: 'u1@x.test' });
  });
});
