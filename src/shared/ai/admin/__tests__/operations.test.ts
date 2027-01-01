import * as v from 'valibot';
import { describe, expect, it } from 'vitest';

import { AI_ADMIN_OPERATIONS, AI_LIMITS, DEFAULT_BOT_SETTINGS } from '@donotdev/core/server';

import { greeting } from '../../builtins/reply';
import { clock, fakeMail, frameworkTexts, guest, harness, now, staff, user } from '../../builtins/__tests__/builtinsFixture';
import { defineCapability } from '../../capabilities/define';
import type { AITurn } from '../../capabilities/stores';
import { aiAdminOperations } from '../operations';
import type { AIAdminOperation } from '../operations';
import { runAIAdmin } from '../run';

const content = (res: { body: unknown }) =>
  (res.body as { structuredContent: Record<string, unknown> }).structuredContent;

/** Logs a turn straight into the store (a route with no outcome unless `over` says). */
const logTurn = (h: ReturnType<typeof harness>, contextId: string, at: string, over: Partial<AITurn> = {}) =>
  h.stores.turns.append({
    contextId,
    at,
    kind: 'route',
    capability: null,
    sub: null,
    actor: null,
    language: 'en',
    status: 200,
    resultType: null,
    code: null,
    text: null,
    reply: null,
    message: null,
    ...over,
  });

/** A report filed in `contextId`. */
const fileReport = (h: ReturnType<typeof harness>, contextId: string, createdAt: string) =>
  h.stores.reports.create({
    kind: 'bug',
    contextId,
    sub: null,
    language: 'en',
    email: null,
    text: 'broken',
    purchase: null,
    purchaseTitle: null,
    items: null,
    page: null,
    appVersion: null,
    createdAt,
  });

/** A writing capability manual approval is possible for. */
const refund = defineCapability({
  name: 'refund',
  inputSchema: v.object({}),
  outputSchema: v.object({ ok: v.literal(true) }),
  annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  approval: { ttlMs: 60_000 },
  handler: async () => ({ resultType: 'complete' as const, structuredContent: { ok: true as const } }),
});

describe('the admin function door', () => {
  it('every operation of the wire contract, reportReply only with the app\'s report mail, faqSync only with its sitemap', () => {
    const mail = { email: fakeMail().email, addresses: async () => ({ from: 'a@x.test', to: 'b@x.test' }) };
    const faqSync = { sitemap: 'https://shop.test/sitemap.xml' };
    expect([...aiAdminOperations({ reportReply: { mail }, faqSync }).keys()]).toEqual([...AI_ADMIN_OPERATIONS]);
    expect([...aiAdminOperations().keys()]).toEqual(
      AI_ADMIN_OPERATIONS.filter((name) => name !== 'reportReply' && name !== 'faqSync')
    );
  });

  it('publish and restore alone set the bot up', () => {
    const supers = [...aiAdminOperations()].flatMap(([name, { task }]) => (task === 'setup' ? [name] : []));
    expect(supers).toEqual(['botSettingsPublish', 'botSettingsRestore']);
  });

  it('none is a capability: the ai function answers 404', async () => {
    const h = harness([]);
    const ctx = await h.open(staff);
    for (const name of AI_ADMIN_OPERATIONS)
      expect((await h.run(staff, ctx, name, {}, { key: 'k' })).status, name).toBe(404);
  });

  it('unknown operation 404, malformed body 400, no account 403, a write without key 400', async () => {
    const h = harness([]);
    expect((await h.admin(staff, 'nope')).status).toBe(404);
    expect((await h.admin(guest, 'stats', { days: 7 })).status).toBe(403);
    expect((await h.admin(staff, 'unansweredHandled', { text: 'x', language: 'en' }, { key: null })).status).toBe(400);
    const malformed = await h.admin(staff, 'stats', {}, { body: { arguments: { days: 7 } } });
    expect(malformed.status).toBe(400);
  });

  it('an answer outside the output schema is a bug: 500, nothing of it sent', async () => {
    const h = harness([]);
    const broken: AIAdminOperation<unknown> = {
      name: 'stats',
      inputSchema: v.object({}),
      outputSchema: v.object({ days: v.number() }),
      write: false,
      personOnly: false,
      task: 'review',
      run: async () => ({ resultType: 'complete', structuredContent: { days: 'seven' } }),
    };
    const res = await runAIAdmin(
      h.ai,
      new Map([['stats', broken]]),
      { name: 'stats', body: { language: 'en', arguments: {} }, idempotencyKey: null, identity: staff, channel: 'http' },
      { stores: h.stores, platform: null, frameworkTexts, jev: h.jev, spend: h.spend, now }
    );
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain('seven');
  });

  it('an input refused on its fields runs nothing; a write is replayed by its key', async () => {
    const h = harness([]);
    expect((await h.admin(staff, 'stats', { days: 0 })).body).toMatchObject({ isError: true, issues: [{ path: 'days' }] });
    expect((await h.admin(staff, 'botSettingsPublish', { note: 'one' }, { key: 'k1' })).status).toBe(200);
    expect((await h.admin(staff, 'botSettingsPublish', { note: 'one' }, { key: 'k1' })).status).toBe(200);
    expect(h.stores.versionRows).toHaveLength(1);
    expect((await h.admin(staff, 'botSettingsPublish', { note: 'two' }, { key: 'k1' })).status).toBe(422);
  });
});

describe('stats and unanswered questions', () => {
  it('stats: KPIs against the previous period of equal length, open reports, unanswered texts grouped', async () => {
    const h = harness([]);
    const a = crypto.randomUUID();
    const b = crypto.randomUUID();
    const old = crypto.randomUUID();
    await logTurn(h, a, '2026-12-08T10:00:00.000Z', { outcome: 'offtopic', text: 'Do you ship to  Canada?' });
    await logTurn(h, b, '2026-12-09T09:00:00.000Z', { outcome: 'offtopic', text: ' do you ship to canada? ', language: 'fr' });
    await logTurn(h, b, '2026-12-09T09:01:00.000Z', { outcome: 'offtopic', text: 'Gift wrap?' });
    await logTurn(h, b, '2026-12-09T09:02:00.000Z', { outcome: 'abuse', text: 'idiot' });
    await logTurn(h, b, '2026-12-09T09:03:00.000Z', { outcome: 'offtopic', text: '   ' });
    await logTurn(h, b, '2026-12-09T09:04:00.000Z', { kind: 'call', capability: 'greeting', status: 500 });
    await logTurn(h, old, '2026-11-30T10:00:00.000Z', { kind: 'call', capability: 'greeting' });
    await logTurn(h, old, '2026-11-30T10:01:00.000Z', { outcome: 'offtopic', text: 'Old question' });
    await h.stores.turns.rate(old, 1, 'up');
    const replied = await fileReport(h, a, '2026-12-08T10:00:00.000Z');
    await fileReport(h, b, '2026-12-09T09:00:00.000Z');
    await h.stores.reports.reply(replied.reportId, 'fixed', '2026-12-08T11:00:00.000Z');
    const counted = content(await h.admin(staff, 'stats', { days: 7 }));
    expect(counted).toMatchObject({
      since: '2026-12-02T10:00:00.000Z',
      until: '2026-12-09T10:00:00.000Z',
      conversations: 2,
      calls: 1,
      routes: 5,
      errors: 1,
      ratingsUp: 0,
      openReports: 1,
      previous: {
        since: '2026-11-25T10:00:00.000Z',
        until: '2026-12-02T10:00:00.000Z',
        conversations: 1,
        calls: 1,
        routes: 1,
        errors: 0,
        ratingsUp: 1,
      },
    });
    expect(counted.unanswered).toEqual([
      { text: 'Gift wrap?', count: 1, lastAt: '2026-12-09T09:01:00.000Z', contextId: b, language: 'en' },
      { text: ' do you ship to canada? ', count: 1, lastAt: '2026-12-09T09:00:00.000Z', contextId: b, language: 'fr' },
      { text: 'Do you ship to  Canada?', count: 1, lastAt: '2026-12-08T10:00:00.000Z', contextId: a, language: 'en' },
    ]);
    expect(await h.stores.turns.unanswered('2026-12-02T10:00:00.000Z', '2026-12-09T10:00:00.000Z', 1)).toHaveLength(1);
  });

  it("unansweredHandled: flags the question's turns (same key, same language), it leaves the list and comes back on a new ask", async () => {
    const h = harness([]);
    const a = crypto.randomUUID();
    const b = crypto.randomUUID();
    await logTurn(h, a, '2026-12-08T10:00:00.000Z', { outcome: 'offtopic', text: 'Do you ship to  Canada?' });
    await logTurn(h, b, '2026-12-08T11:00:00.000Z', { outcome: 'offtopic', text: ' do you ship to canada? ' });
    await logTurn(h, b, '2026-12-08T12:00:00.000Z', { outcome: 'offtopic', text: 'Do you ship to Canada?', language: 'fr' });
    await logTurn(h, b, '2026-12-08T13:00:00.000Z', { capability: 'faq', text: 'do you ship to canada?' });
    await logTurn(h, b, '2026-12-08T14:00:00.000Z', { outcome: 'offtopic', text: 'Gift wrap?' });
    const listed = async () =>
      (content(await h.admin(staff, 'stats', { days: 7 })).unanswered as { text: string; count: number; language: string }[]).map(
        (u) => `${u.language}:${u.text.trim().toLowerCase()}:${u.count}`
      );
    expect(await listed()).toEqual(['en:do you ship to canada?:2', 'en:gift wrap?:1', 'fr:do you ship to canada?:1']);

    const marked = await h.admin(staff, 'unansweredHandled', { text: 'DO YOU SHIP TO CANADA?', language: 'en' });
    expect(marked.status).toBe(200);
    expect(content(marked)).toEqual({ handled: 2 });
    expect(content(await h.admin(staff, 'unansweredHandled', { text: 'Do you ship to Canada?', language: 'en' }))).toEqual({
      handled: 0,
    });
    expect(await listed()).toEqual(['en:gift wrap?:1', 'fr:do you ship to canada?:1']);

    await logTurn(h, a, '2026-12-09T09:00:00.000Z', { outcome: 'offtopic', text: 'do you ship to canada?' });
    expect(await listed()).toEqual(['en:do you ship to canada?:1', 'en:gift wrap?:1', 'fr:do you ship to canada?:1']);

    expect((await h.admin(staff, 'unansweredHandled', { text: '  ', language: 'en' })).body).toMatchObject({
      isError: true,
      issues: [{ path: 'text' }],
    });
  });

  it('stats reads the turn log the ai function writes: ratings and calls per capability', async () => {
    const h = harness([greeting()]);
    const a = await h.open(user);
    await h.run(user, a, 'greeting');
    await h.run(user, a, 'greeting');
    await h.stores.turns.rate(a, 2, 'up');
    const b = await h.open(user);
    await h.run(user, b, 'greeting');
    await h.stores.turns.rate(b, 1, 'down');
    clock.at += 60_000;
    const counted = content(await h.admin(staff, 'stats', { days: 7 }));
    expect(counted).toMatchObject({ ratingsUp: 1, ratingsDown: 1 });
    expect(counted.capabilities).toEqual(expect.arrayContaining([{ capability: 'greeting', calls: 3, errors: 0 }]));
  });
});

describe('publish and restore', () => {
  it('a draft edit changes nothing until published; the published retention is what the server applies', async () => {
    const h = harness([]);
    await h.stores.settings.saveDraft({ ...DEFAULT_BOT_SETTINGS, retentionDays: 90, disabled: ['joke'] });
    expect((await h.stores.settings.published('shop')).retentionDays).toBeNull();
    const published = content(await h.admin(staff, 'botSettingsPublish', { note: 'Keep 90 days' }));
    expect(published.publishedAt).toBe('2026-12-09T10:00:00.000Z');
    expect(await h.stores.settings.published('shop')).toMatchObject({ retentionDays: 90, disabled: ['joke'] });
  });

  it('publish: a note is required; each publish is a version (settings, note, author, date), the last ones kept', async () => {
    const h = harness([]);
    expect((await h.admin(staff, 'botSettingsPublish')).body).toMatchObject({
      isError: true,
      issues: [{ path: 'note' }],
    });
    expect((await h.admin(staff, 'botSettingsPublish', { note: '   ' })).body).toMatchObject({ isError: true });
    expect(h.stores.versionRows).toHaveLength(0);
    expect(await h.stores.settings.read()).toMatchObject({ published: null });

    await h.stores.settings.saveDraft({ ...DEFAULT_BOT_SETTINGS, retentionDays: 30 });
    const first = content(await h.admin(staff, 'botSettingsPublish', { note: ' Keep 30 days ' }));
    expect(h.stores.versionRows).toEqual([
      {
        versionId: first.versionId,
        note: 'Keep 30 days',
        author: 'a1',
        publishedAt: first.publishedAt,
        settings: expect.objectContaining({ retentionDays: 30 }),
      },
    ]);
    expect(await h.stores.settings.read()).toMatchObject({
      published: { retentionDays: 30 },
      publishedAt: first.publishedAt,
    });

    for (let i = 0; i < AI_LIMITS.BOT_VERSIONS_KEPT + 3; i += 1) {
      clock.at += 60_000;
      await h.admin(staff, 'botSettingsPublish', { note: `n${i}` });
    }
    expect(h.stores.versionRows).toHaveLength(AI_LIMITS.BOT_VERSIONS_KEPT);
    expect(h.stores.versionRows.map((r) => r.versionId)).not.toContain(first.versionId);
  });

  it('botTextsSave: edits the texts of the draft, nothing else, nothing live', async () => {
    const h = harness([]);
    await h.stores.settings.saveDraft({ ...DEFAULT_BOT_SETTINGS, disabled: ['joke'], texts: { fr: { a: 'A' } } });
    const textEdits = [
      { language: 'fr', key: 'a', text: null },
      { language: 'en', key: 'b', text: 'B' },
    ];
    expect(content(await h.admin(staff, 'botTextsSave', { textEdits }))).toEqual({ saved: true });
    expect(await h.stores.settings.read()).toMatchObject({
      draft: { disabled: ['joke'], texts: { en: { b: 'B' } } },
      published: null,
    });
    const setup = await h.admin(staff, 'botTextsSave', { textEdits: [], disabled: [] });
    expect((await h.stores.settings.read()).draft.disabled, JSON.stringify(setup.body)).toEqual(['joke']);
  });

  it('botTextsPublish: the texts of the draft go live, as a version; the rest of the draft stays a draft', async () => {
    const h = harness([refund]);
    await h.stores.settings.saveDraft({ ...DEFAULT_BOT_SETTINGS, retentionDays: 30 });
    await h.admin(staff, 'botSettingsPublish', { note: 'v1' });
    const texts = { en: { 'capability.welcome.default': 'Welcome back' } };
    const draft = { ...DEFAULT_BOT_SETTINGS, retentionDays: 90, disabled: ['refund'], texts };
    await h.stores.settings.saveDraft(draft);
    clock.at += 60_000;
    expect((await h.admin(staff, 'botTextsPublish', { note: 'Wording' })).body).toMatchObject({
      structuredContent: { versionId: expect.any(String) },
    });
    expect(await h.stores.settings.read()).toMatchObject({
      draft,
      published: { retentionDays: 30, disabled: [], texts },
    });
    expect(h.stores.versionRows.at(-1)).toMatchObject({ note: 'Wording', settings: { retentionDays: 30, texts } });
  });

  it('restore: a version into the draft only; the draft keeps its approval modes unless asked', async () => {
    const h = harness([refund]);
    await h.stores.settings.saveDraft({ ...DEFAULT_BOT_SETTINGS, retentionDays: 30, approval: { refund: 'auto' } });
    const v1 = content(await h.admin(staff, 'botSettingsPublish', { note: 'v1' }));
    clock.at += 60_000;
    await h.stores.settings.saveDraft({ ...DEFAULT_BOT_SETTINGS, retentionDays: 90, approval: { refund: 'manual' } });
    await h.admin(staff, 'botSettingsPublish', { note: 'v2' });

    expect(content(await h.admin(staff, 'botSettingsRestore', { versionId: v1.versionId }))).toEqual({
      restored: true,
      approvalDiffers: true,
    });
    expect(await h.stores.settings.read()).toMatchObject({
      draft: { retentionDays: 30, approval: { refund: 'manual' } },
      published: { retentionDays: 90, approval: { refund: 'manual' } },
    });
    expect(h.stores.versionRows).toHaveLength(2);

    expect(content(await h.admin(staff, 'botSettingsRestore', { versionId: v1.versionId, approval: true }))).toEqual({
      restored: true,
      approvalDiffers: false,
    });
    expect((await h.stores.settings.read()).draft.approval).toEqual({ refund: 'auto' });

    expect((await h.admin(staff, 'botSettingsRestore', { versionId: crypto.randomUUID() })).body).toMatchObject({
      isError: true,
      issues: [{ path: 'versionId' }],
    });
  });
});
