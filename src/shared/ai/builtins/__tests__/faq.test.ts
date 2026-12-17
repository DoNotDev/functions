// packages/functions/src/shared/ai/builtins/__tests__/faq.test.ts
// faq: the app's live entries and the stored ones; an entry by button with its actions filtered by their targets' when; a typed question
// matched by Jev against the entries this caller may read; no match completes with contact;
// a members-only entry is never read by a guest (filtered in the store), by button or by Jev;
// a button press costs only faq's cheap limit, a typed question also the caller's route budget;
// the bot serves live stored entries only, never a draft or a deleted one (the CRUD's statuses).

import * as v from 'valibot';
import { beforeEach, describe, expect, it } from 'vitest';

import { defineCapability } from '../../capabilities/define';
import { contact } from '../contact';
import { faq } from '../faq';
import { ADMIN, choice, editorEntry, guest, harness, jevResult, t, user } from './builtinsFixture';

const secret = defineCapability({
  name: 'secret',
  inputSchema: v.object({}),
  outputSchema: v.object({}),
  annotations: { readOnlyHint: true },
  when: ADMIN,
  handler: async () => ({ resultType: 'complete', structuredContent: {} }),
});

let h: ReturnType<typeof harness>;

const live = [
  { language: 'en', key: 'delivery', question: 'How long does delivery take?', answer: '2 days',
    actions: [{ name: 'faq', arguments: { entry: 'returns' }, title: 'capability.faq.none' }, { name: 'secret' }, { name: 'contact' }] },
  { language: 'en', key: 'returns', question: 'Can I return an item?', answer: '30 days' },
  { language: 'en', key: 'proPrices', question: 'What are the pro prices?', answer: 'Pro grid', permission: 'signed-in' },
  { language: 'fr', key: 'delivery', question: 'Délai ?', answer: '2 jours' },
];

describe('faq built-in', () => {
  beforeEach(async () => {
    h = harness([faq({ entries: async () => live }), contact({ channel: 'mailto' }), secret]);
  });

  it('by button: the answer, and only the actions the caller may run now, titled (text key, else the capability title)', async () => {
    const ctx = await h.open(guest);
    const res = await h.run(guest, ctx, 'faq', { entry: 'delivery' });
    expect(res.body).toMatchObject({
      resultType: 'complete',
      structuredContent: { text: '2 days' },
      actions: [
        { name: 'faq', arguments: { entry: 'returns' }, title: t('capability.faq.none') },
        { name: 'contact', title: t('capability.contact.title') },
      ],
    });
    expect(h.jev.call).not.toHaveBeenCalled();
  });

  it('a typed question is matched by Jev among the entries this caller may read', async () => {
    const ctx = await h.open(user);
    h.answer(jevResult({ faq: choice('faq_2', 0.8) }));
    const res = await h.run(user, ctx, 'faq', { question: 'pro prices?' });
    const criteria = (h.requests[0]!.questions.faq as { criteria: Record<string, string> }).criteria;
    expect(criteria).toEqual({
      faq_0: 'How long does delivery take?',
      faq_1: 'Can I return an item?',
      faq_2: 'What are the pro prices?',
      none: 'None of these questions: the message asks something else',
    });
    expect(res.body).toMatchObject({ structuredContent: { text: 'Pro grid' } });
  });

  it('no match (none, low confidence, unknown entry) completes with contact', async () => {
    const ctx = await h.open(guest);
    h.answer(jevResult({ faq: choice('none') }), jevResult({ faq: choice('faq_0', 0.3) }));
    const none = { resultType: 'complete', structuredContent: { text: t('capability.faq.none') }, actions: [{ name: 'contact' }] };
    expect((await h.run(guest, ctx, 'faq', { question: 'weather?' })).body).toMatchObject(none);
    expect((await h.run(guest, ctx, 'faq', { question: 'delivery maybe?' })).body).toMatchObject(none);
    expect((await h.run(guest, ctx, 'faq', { entry: 'nope' })).body).toMatchObject(none);
  });

  it('a members-only entry is hidden from a guest: by button, and absent from what Jev sees', async () => {
    const ctx = await h.open(guest);
    expect((await h.run(guest, ctx, 'faq', { entry: 'proPrices' })).body).toMatchObject({
      structuredContent: { text: t('capability.faq.none') },
    });
    h.answer(jevResult({ faq: choice('none') }));
    await h.run(guest, ctx, 'faq', { question: 'pro prices?' });
    expect(JSON.stringify(h.requests[0]!.questions)).not.toContain('What are the pro prices?');
  });

  it('a path: every answer ends on the goal, then the questions not answered yet in this conversation, then its own buttons', async () => {
    const entries = [
      { language: 'en', key: 'start', question: 'Pro?', answer: 'Welcome' },
      { language: 'en', key: 'delivery', question: 'Delivery?', answer: '2 days', actions: [{ name: 'secret' }] },
      { language: 'en', key: 'returns', question: 'Returns?', answer: '30 days' },
      { language: 'en', key: 'payment', question: 'Payment?', answer: 'Card' },
    ];
    const questions = ['delivery', 'returns', 'payment'].map((entry) => ({ entry, title: 'capability.faq.none' }));
    h = harness([faq({ entries: async () => entries, paths: [{ from: ['start'], questions, goal: { name: 'contact' } }] }), contact({ channel: 'mailto' }), secret]);
    const ctx = await h.open(guest);
    const offered = async (entry: string) => {
      const res = await h.run(guest, ctx, 'faq', { entry });
      expect(res.body).toMatchObject({ structuredContent: { entry } });
      return ((res.body as { actions: { name: string; arguments?: { entry?: string } }[] }).actions).map((a) => a.arguments?.entry ?? a.name);
    };
    expect(await offered('start')).toEqual(['contact', 'delivery', 'returns', 'payment']);
    expect(await offered('returns')).toEqual(['contact', 'delivery', 'payment']);
    // its own buttons follow (`secret`: admins only, dropped for a guest)
    expect(await offered('delivery')).toEqual(['contact', 'payment']);
    expect(await offered('payment')).toEqual(['contact']);
    // another conversation starts the path over
    expect((await h.run(user, await h.open(user), 'faq', { entry: 'start' })).body).toMatchObject({ actions: [{ name: 'contact' }, {}, {}, {}] });
  });

  it('the app entries are read live on every call, nothing is stored', async () => {
    let answer = 'v1';
    h = harness([faq({ entries: async () => [{ language: 'en', key: 'k', question: 'Q?', answer }] })]);
    const ctx = await h.open(guest);
    expect((await h.run(guest, ctx, 'faq', { entry: 'k' })).body).toMatchObject({ structuredContent: { text: 'v1' } });
    answer = 'v2';
    expect((await h.run(guest, ctx, 'faq', { entry: 'k' })).body).toMatchObject({ structuredContent: { text: 'v2' } });
    expect(h.stores.faqRows).toHaveLength(0);
  });

  it('stored entries (editor, crawl) are read too; on one key the live entry wins, even when the caller may not read it', async () => {
    const stored = (key: string, answer: string, permission: string | null = null) =>
      h.stores.faqRows.push(editorEntry({ language: 'en', key, question: `Q ${key}?`, answer, permission }));
    stored('delivery', 'stored delivery');
    stored('proPrices', 'stored pro');
    stored('extra', 'stored extra');
    const ctx = await h.open(guest);
    expect((await h.run(guest, ctx, 'faq', { entry: 'delivery' })).body).toMatchObject({ structuredContent: { text: '2 days' } });
    expect((await h.run(guest, ctx, 'faq', { entry: 'extra' })).body).toMatchObject({ structuredContent: { text: 'stored extra' } });
    expect((await h.run(guest, ctx, 'faq', { entry: 'proPrices' })).body).toMatchObject({ structuredContent: { text: t('capability.faq.none') } });
    h.answer(jevResult({ faq: choice('none') }));
    await h.run(guest, ctx, 'faq', { question: 'anything?' });
    const criteria = (h.requests[0]!.questions.faq as { criteria: Record<string, string> }).criteria;
    expect(Object.values(criteria)).toEqual([
      'How long does delivery take?',
      'Can I return an item?',
      'Q extra?',
      'None of these questions: the message asks something else',
    ]);
  });

  it('serves live stored entries only: a draft or a deleted one is never read, by button or by Jev', async () => {
    h.stores.faqRows.push(
      { ...editorEntry({ language: 'en', key: 'drafted', question: 'Q drafted?', answer: 'not yet' }), status: 'draft' },
      { ...editorEntry({ language: 'en', key: 'removed', question: 'Q removed?', answer: 'gone' }), status: 'deleted' },
      editorEntry({ language: 'en', key: 'extra', question: 'Q extra?', answer: 'stored extra' })
    );
    const ctx = await h.open(guest);
    for (const entry of ['drafted', 'removed'])
      expect((await h.run(guest, ctx, 'faq', { entry })).body, entry).toMatchObject({
        structuredContent: { text: t('capability.faq.none') },
      });
    expect(await h.stores.faq.list({ language: null, key: null }, { limit: 10, after: null })).toEqual([
      expect.objectContaining({ key: 'extra', feeder: 'editor' }),
    ]);
    h.answer(jevResult({ faq: choice('none') }));
    await h.run(guest, ctx, 'faq', { question: 'anything?' });
    const criteria = (h.requests[0]!.questions.faq as { criteria: Record<string, string> }).criteria;
    expect(Object.values(criteria)).not.toContain('Q drafted?');
    expect(Object.values(criteria)).not.toContain('Q removed?');
    expect(Object.values(criteria)).toContain('Q extra?');
  });

  it('an invalid or duplicate live entry fails the call: nothing is answered', async () => {
    for (const entries of [
      [{ ...live[0]!, answer: '  ' }],
      [live[0]!, live[0]!],
    ]) {
      h = harness([faq({ entries: async () => entries })]);
      const ctx = await h.open(guest);
      expect((await h.run(guest, ctx, 'faq', { entry: 'returns' })).status).toBe(500);
    }
  });

  it('without a contact capability the offer is dropped, the reply stays', async () => {
    h = harness([faq()]);
    const ctx = await h.open(guest);
    expect((await h.run(guest, ctx, 'faq', {})).body).toMatchObject({
      structuredContent: { text: t('capability.faq.none') },
      actions: [],
    });
  });

  it('rate limits: a button press spends nothing of route; a typed question spends route first, 429 over it', async () => {
    const ctx = await h.open(user);
    await h.run(user, ctx, 'faq', { entry: 'delivery' });
    expect(h.spend).not.toHaveBeenCalled();
    h.answer(jevResult({ faq: choice('faq_1', 0.8) }));
    await h.run(user, ctx, 'faq', { question: 'returns?' });
    expect(h.spend).toHaveBeenCalledWith('ai-route', expect.objectContaining({ user: expect.any(Object) }));
    // the turn logs the typed message and the answer
    expect(h.stores.log.at(-1)).toMatchObject({ capability: 'faq', text: 'returns?', reply: '30 days' });
    h.budget.left = 0;
    const limited = await h.run(user, ctx, 'faq', { question: 'returns?' });
    expect(limited).toMatchObject({ status: 429, body: { code: 'rate-limit-exceeded' } });
    expect(h.jev.call).toHaveBeenCalledTimes(1);
  });
});
