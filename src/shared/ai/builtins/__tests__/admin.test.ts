// packages/functions/src/shared/ai/builtins/__tests__/admin.test.ts
// Admin built-ins: every one gated by the app's when (a non-admin is refused before any read);
// each answer matches its outputSchema (runCapability checks it: a mismatch would be a 500); faq
// edits touch editor entries only; settings are a draft until published; the published retention
// is what the server applies. Their published schemas carry a title on every field and on every
// enum option in English (screens are generated from them).

import { describe, expect, it } from 'vitest';

import aiEn from '@donotdev/core/locales/lazy/ai_en.json' with { type: 'json' };

import { describeTools } from '../../capabilities/describe';
import { createTexts, flattenMessages } from '../../capabilities/translate';
import {
  approvals,
  botSettings,
  botSettingsPublish,
  botSettingsSave,
  conversation,
  conversations,
  faqEntries,
  faqEntryDelete,
  faqEntrySave,
  reports,
  stats,
} from '../admin';
import { faqRowHash } from '../faqSync';
import { greeting } from '../reply';
import { ADMIN, harness, staff, user } from './builtinsFixture';

const admin = [
  reports({ when: ADMIN }),
  approvals({ when: ADMIN }),
  conversations({ when: ADMIN }),
  conversation({ when: ADMIN }),
  stats({ when: ADMIN }),
  faqEntries({ when: ADMIN }),
  faqEntrySave({ when: ADMIN }),
  faqEntryDelete({ when: ADMIN }),
  botSettings({ when: ADMIN }),
  botSettingsSave({ when: ADMIN }),
  botSettingsPublish({ when: ADMIN }),
];

const content = (res: { body: unknown }) =>
  (res.body as { structuredContent: Record<string, unknown> })
    .structuredContent;

describe('admin built-ins', () => {
  it('a caller without the when is refused on every one, before any read', async () => {
    const h = harness([...admin]);
    const ctx = await h.open(user);
    for (const cap of admin) {
      const res = await h.run(user, ctx, cap.name, {}, { key: 'k' });
      expect(res.status, cap.name).toBe(403);
    }
  });

  it('reports: newest first, filtered by status, rows typed as published', async () => {
    const h = harness([...admin]);
    const at = (minute: number) => `2026-12-09T10:0${minute}:00.000Z`;
    const base = {
      kind: 'contact' as const,
      contextId: crypto.randomUUID(),
      sub: null,
      language: 'en',
      email: 'a@b.test',
      text: 'hi',
      purchase: null,
      page: null,
      appVersion: null,
    };
    const first = await h.stores.reports.create({ ...base, createdAt: at(1) });
    await h.stores.reports.create({ ...base, createdAt: at(2) });
    await h.stores.reports.reply(first.reportId, 'done', at(3));
    const ctx = await h.open(staff);
    const all = content(await h.run(staff, ctx, 'reports'));
    expect(
      (all.reports as { createdAt: string }[]).map((r) => r.createdAt)
    ).toEqual([at(2), at(1)]);
    const open = content(
      await h.run(staff, ctx, 'reports', { status: 'open' })
    );
    expect(open.reports).toHaveLength(1);
  });

  it('lists page like CRUD: limit, startAfter in; hasMore, lastVisible out; ties by id, no row twice', async () => {
    const h = harness([...admin]);
    const createdAt = '2026-12-09T10:00:00.000Z';
    for (let i = 0; i < 5; i += 1)
      await h.stores.reports.create({
        kind: 'bug',
        contextId: crypto.randomUUID(),
        sub: null,
        language: 'en',
        email: null,
        text: `r${i}`,
        purchase: null,
        page: null,
        appVersion: null,
        createdAt,
      });
    const ctx = await h.open(staff);
    const seen: string[] = [];
    let startAfter: string | null = null;
    let pages = 0;
    do {
      const page = content(
        await h.run(staff, ctx, 'reports', { limit: 2, startAfter })
      );
      seen.push(...(page.reports as { reportId: string }[]).map((r) => r.reportId));
      expect(page.hasMore).toBe(page.lastVisible !== null);
      startAfter = page.lastVisible as string | null;
      pages += 1;
    } while (startAfter !== null);
    expect(pages).toBe(3);
    expect(seen).toEqual([...seen].sort());
    expect(new Set(seen).size).toBe(5);
    const bad = await h.run(staff, ctx, 'reports', { startAfter: 'not a cursor' });
    expect(bad.status).toBe(400);
  });

  it('faq entries page by language then key', async () => {
    const h = harness([...admin]);
    const ctx = await h.open(staff);
    for (const [language, key] of [['fr', 'a'], ['en', 'b'], ['en', 'a']])
      await h.run(staff, ctx, 'faqEntrySave', { language, key, question: 'Q?', answer: 'A.' });
    const first = content(await h.run(staff, ctx, 'faqEntries', { limit: 2 }));
    const second = content(
      await h.run(staff, ctx, 'faqEntries', { limit: 2, startAfter: first.lastVisible })
    );
    const keys = (page: Record<string, unknown>) =>
      (page.entries as { language: string; key: string }[]).map((e) => `${e.language}.${e.key}`);
    expect([...keys(first), ...keys(second)]).toEqual(['en.a', 'en.b', 'fr.a']);
    expect(second).toMatchObject({ hasMore: false, lastVisible: null });
  });

  it('approvals: the working tasks not yet expired, with requester and input', async () => {
    const h = harness([...admin]);
    const contextId = crypto.randomUUID();
    const task = {
      capability: 'refund',
      contextId,
      requester: { sub: 'u1' },
      input: { order: 'KB-001' },
      language: 'en',
      createdAt: '2026-12-09T09:00:00.000Z',
    };
    await h.stores.tasks.create({
      ...task,
      expiresAt: '2026-12-10T09:00:00.000Z',
    });
    await h.stores.tasks.create({
      ...task,
      expiresAt: '2026-12-09T09:30:00.000Z',
    });
    const ctx = await h.open(staff);
    const { tasks } = content(await h.run(staff, ctx, 'approvals'));
    expect(tasks).toEqual([
      expect.objectContaining({
        capability: 'refund',
        requester: 'u1',
        actor: null,
        input: { order: 'KB-001' },
      }),
    ]);
  });

  it('conversations, conversation and stats read the turn log', async () => {
    const h = harness([greeting(), ...admin]);
    const a = await h.open(user);
    await h.run(user, a, 'greeting');
    await h.run(user, a, 'greeting');
    await h.stores.turns.rate(a, 2, 'up');
    const b = await h.open(user);
    await h.run(user, b, 'greeting');
    await h.stores.turns.rate(b, 1, 'down');
    const ctx = await h.open(staff);
    const list = content(await h.run(staff, ctx, 'conversations'));
    expect(list.conversations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          contextId: a,
          sub: 'u1',
          turns: 2,
          routes: 0,
          ratingsUp: 1,
          ratingsDown: 0,
        }),
        expect.objectContaining({ contextId: b, ratingsUp: 0, ratingsDown: 1 }),
      ])
    );
    // the poor-ratings view: only the conversations with a thumbs down
    const poor = content(await h.run(staff, ctx, 'conversations', { rating: 'down' }));
    expect(poor.conversations).toEqual([expect.objectContaining({ contextId: b, ratingsDown: 1 })]);
    const one = content(
      await h.run(staff, ctx, 'conversation', { contextId: a })
    );
    expect(one.turns).toEqual([
      expect.objectContaining({
        seq: 1,
        kind: 'call',
        capability: 'greeting',
        rating: null,
      }),
      expect.objectContaining({ seq: 2, rating: 'up' }),
    ]);
    const counted = content(await h.run(staff, ctx, 'stats', { days: 7 }));
    expect(counted).toMatchObject({ ratingsUp: 1, ratingsDown: 1 });
    expect(counted.capabilities).toEqual(
      expect.arrayContaining([{ capability: 'greeting', calls: 3, errors: 0 }])
    );
  });

  it('faq entries: the editor saves and deletes its own entries; a fed entry is refused', async () => {
    const h = harness([...admin]);
    const fed = {
      language: 'en',
      key: 'delivery',
      question: 'Delivery?',
      answer: '2 days',
      permission: null,
      actions: [],
      source: null,
    };
    await h.stores.faq.sync('crawl', [{ ...fed, hash: await faqRowHash(fed) }]);
    const ctx = await h.open(staff);
    const refused = await h.run(staff, ctx, 'faqEntrySave', {
      language: 'en',
      key: 'delivery',
      question: 'Q',
      answer: 'A',
    });
    expect(refused.body).toMatchObject({
      isError: true,
      issues: [{ path: 'key' }],
    });
    const saved = await h.run(staff, ctx, 'faqEntrySave', {
      language: 'en',
      key: 'hours',
      question: 'Hours?',
      answer: '9-5',
    });
    expect(content(saved)).toEqual({ saved: true });
    const { entries } = content(
      await h.run(staff, ctx, 'faqEntries', { language: 'en' })
    );
    expect(
      (entries as { key: string; feeder: string }[]).map((e) => [
        e.key,
        e.feeder,
      ])
    ).toEqual([
      ['delivery', 'crawl'],
      ['hours', 'editor'],
    ]);
    expect(
      (
        await h.run(staff, ctx, 'faqEntryDelete', {
          language: 'en',
          key: 'delivery',
        })
      ).body
    ).toMatchObject({ isError: true });
    expect(
      content(
        await h.run(staff, ctx, 'faqEntryDelete', {
          language: 'en',
          key: 'hours',
        })
      )
    ).toEqual({ deleted: true });
  });

  it('bot settings: a saved draft changes nothing until published', async () => {
    const h = harness([...admin]);
    const ctx = await h.open(staff);
    expect(content(await h.run(staff, ctx, 'botSettings'))).toMatchObject({
      published: null,
      publishedAt: null,
    });
    await h.run(staff, ctx, 'botSettingsSave', {
      retentionDays: 90,
      disabled: ['joke'],
    });
    expect(
      (await h.stores.settings.published('shop')).retentionDays
    ).toBeNull();
    const published = content(await h.run(staff, ctx, 'botSettingsPublish'));
    expect(published.publishedAt).toBe('2026-12-09T10:00:00.000Z');
    expect(await h.stores.settings.published('shop')).toMatchObject({
      retentionDays: 90,
      disabled: ['joke'],
    });
    expect(content(await h.run(staff, ctx, 'botSettings'))).toMatchObject({
      draft: { retentionDays: 90 },
      published: { retentionDays: 90 },
    });
  });

  it('published schemas: every field and enum option of every admin built-in has an English title', async () => {
    const h = harness([...admin]);
    const EN = flattenMessages(
      (aiEn as { capability: unknown }).capability,
      'capability'
    );
    const texts = await createTexts('en', 'en', { framework: () => EN });
    const untitled: string[] = [];
    const walk = (schema: unknown, at: string) => {
      if (typeof schema !== 'object' || schema === null) return;
      const s = schema as Record<string, unknown>;
      for (const key of ['oneOf', 'anyOf'] as const)
        if (Array.isArray(s[key]))
          for (const o of s[key] as Record<string, unknown>[])
            if (typeof o.const === 'string' && o.title === o.const)
              untitled.push(`${at}=${o.const}`);
            else walk(o, at);
      if (s.properties && typeof s.properties === 'object')
        for (const [name, p] of Object.entries(
          s.properties as Record<string, Record<string, unknown>>
        )) {
          if (typeof p.title !== 'string') untitled.push(`${at}.${name}`);
          walk(p, `${at}.${name}`);
        }
      if (s.items) walk(s.items, at);
      if (s.additionalProperties) walk(s.additionalProperties, at);
    };
    for (const tool of describeTools(h.ai, null, texts)) {
      walk(tool.inputSchema, `${tool.name}.input`);
      walk(tool.outputSchema, `${tool.name}.output`);
    }
    expect(untitled).toEqual([]);
  });
});
