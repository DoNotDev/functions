// packages/functions/src/shared/ai/builtins/__tests__/answer.test.ts
// answer: the app's passages for this caller; no passage → contact without a model call; the
// Jev check below the threshold → contact, the refused reply never shown; a passed reply comes
// with the passages' links. Text replies: one rendered text each, small talk of the chat only.

import { describe, expect, it, vi } from 'vitest';

import { AI_ROUTE } from '@donotdev/core/server';

import { describeTools } from '../../capabilities/describe';
import { aiLimits } from '../../capabilities/limits';
import { createTexts } from '../../capabilities/translate';
import { answer } from '../answer';
import { contact } from '../contact';
import { goodbye, greeting, joke, thanks } from '../reply';
import { frameworkTexts, guest, harness, jevResult, noul, t, user } from './builtinsFixture';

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
    expect(llm.mock.calls[0]![0]).toMatchObject({ model: 'claude-test', maxTokens: 2_000 });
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

  it('offered everywhere, or where the app says (a public MCP keeps paid calls out)', () => {
    const options = { retrieve: async () => [], llm: async () => ({ text: '' }), model: 'claude-test' };
    expect(answer(options).spec.offeredOn).toEqual(['chat', 'button', 'api', 'mcp']);
    expect(answer({ ...options, offeredOn: ['chat', 'button'] }).spec.offeredOn).toEqual(['chat', 'button']);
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

  it('are small talk of the chat: typed, never a button, in no API or MCP list, refused to an agent', async () => {
    const replies = [greeting(), goodbye(), thanks(), joke()];
    const h = harness(replies);
    const texts = await createTexts('en', 'en', { framework: frameworkTexts });
    expect(describeTools(h.ai, null, texts, 'api')).toEqual([]);
    expect(describeTools(h.ai, null, texts, 'mcp')).toEqual([]);
    const ctx = await h.open(user);
    for (const { name, spec } of replies) {
      expect(spec.offeredOn).toEqual(['chat']);
      expect((await h.run(user, ctx, name, {}, { channel: 'mcp' })).status).toBe(403);
      expect(() => harness(replies, { scope: [{ name }] })).toThrow(/is not offered as a button/);
    }
  });
});
