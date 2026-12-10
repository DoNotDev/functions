// packages/functions/src/shared/ai/builtins/__tests__/answer.test.ts
// answer: the app's passages for this caller; no passage → contact without a model call; the
// Jev check below the threshold → contact, the refused reply never shown; a passed reply comes
// with the passages' links. Text replies: one rendered text each.

import { describe, expect, it, vi } from 'vitest';

import { AI_ROUTE } from '@donotdev/core/server';

import { aiLimits } from '../../capabilities/limits';
import { answer } from '../answer';
import { contact } from '../contact';
import { goodbye, greeting, joke, thanks } from '../reply';
import { guest, harness, jevResult, noul, t, user } from './builtinsFixture';

function setup(passages: { text: string; title?: string; url?: string }[]) {
  const retrieve = vi.fn(async () => passages);
  const llm = vi.fn(async () => ({ text: 'Delivery takes 2 days.' }));
  const h = harness([answer({ retrieve, llm, model: 'claude-test' }), contact({ channel: 'mailto' })]);
  return { h, retrieve, llm };
}

describe('answer built-in', () => {
  it('answers from the passages, checked by Jev, with their links', async () => {
    const { h, retrieve, llm } = setup([
      { text: 'Delivery: 2 days.', title: 'Shipping', url: 'https://shop.test/shipping' },
      { text: 'More on delivery.', url: 'https://shop.test/shipping' },
    ]);
    const ctx = await h.open(user);
    h.answer(jevResult({ check: noul(0.9) }));
    const res = await h.run(user, ctx, 'answer', { question: 'how long is delivery?' });
    expect(res.body).toMatchObject({
      resultType: 'complete',
      structuredContent: { text: 'Delivery takes 2 days.', links: [{ title: 'Shipping', url: 'https://shop.test/shipping' }] },
    });
    expect(retrieve.mock.calls[0]![0]).toBe('how long is delivery?');
    expect(retrieve.mock.calls[0]![1]).toMatchObject({ sub: 'u1' });
    expect(llm.mock.calls[0]![0]).toMatchObject({ model: 'claude-test', maxTokens: 400 });
    expect(h.requests[0]!.questions.check).toMatchObject({ type: 'noul' });
  });

  it('below the threshold: contact, and the refused reply is never shown', async () => {
    const { h } = setup([{ text: 'Delivery: 2 days.' }]);
    const ctx = await h.open(guest);
    h.answer(jevResult({ check: noul(AI_ROUTE.MIN_CONFIDENCE - 0.01) }));
    const res = await h.run(guest, ctx, 'answer', { question: 'how long?' });
    expect(res.body).toMatchObject({
      structuredContent: { text: t('capability.answer.none') },
      actions: [{ name: 'contact' }],
    });
    expect(JSON.stringify(res.body)).not.toContain('Delivery takes');
  });

  it('no passage: contact, no model and no Jev call', async () => {
    const { h, llm } = setup([]);
    const ctx = await h.open(guest);
    expect((await h.run(guest, ctx, 'answer', { question: 'anything' })).body).toMatchObject({
      structuredContent: { text: t('capability.answer.none') },
      actions: [{ name: 'contact' }],
    });
    expect(llm).not.toHaveBeenCalled();
    expect(h.jev.call).not.toHaveBeenCalled();
  });

  it("is priced like route (a model and a Jev call), the app's limits win", () => {
    const { h } = setup([]);
    expect(aiLimits(h.ai, 'answer')).toEqual({ user: AI_ROUTE.RATE_LIMIT, guest: AI_ROUTE.GUEST_RATE_LIMIT });
    expect(aiLimits(h.ai, 'contact')).toEqual({ user: AI_ROUTE.CHEAP_RATE_LIMIT, guest: AI_ROUTE.CHEAP_RATE_LIMIT });
  });
});

describe('text replies', () => {
  it('each answers its rendered reply, read-only', async () => {
    const h = harness([greeting(), goodbye(), thanks(), joke()]);
    const ctx = await h.open(guest);
    for (const name of ['greeting', 'goodbye', 'thanks', 'joke']) {
      expect(h.ai.get(name)!.spec.annotations.readOnlyHint).toBe(true);
      expect((await h.run(guest, ctx, name)).body).toMatchObject({
        structuredContent: { text: t(`capability.${name}.reply`) },
      });
    }
  });
});
