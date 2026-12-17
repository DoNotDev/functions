// packages/functions/src/shared/ai/capabilities/__tests__/route.test.ts
// ai/route: candidates are the capabilities with a description whose when holds (disabled ones
// out), a capability over tables once per table the chat offers ("<verb>.<table>", its own when
// and switch, routed with `arguments: { table }`), plus the internal criteria; outcomes
// capability / offtopic (low confidence too) / gibberish / abuse / blocked / unavailable;
// gibberish and abuse counted, the hit reaching the block answers blocked, a blocked caller gets
// blocked without Jev; Jev down → fallback classifier → unavailable + contact; offtopic offers the
// scope and contact, blocked contact; session cap; typing closed and foreign context refused;
// every routed text logged; complaints are left to the capabilities (`bug`), not off topic. An
// API-only capability (`api`) is never a candidate nor a scope button.

import * as v from 'valibot';

import { AI_ROUTE } from '@donotdev/core/server';
import type { CallerIdentity } from '@donotdev/core/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { defineCapability } from '../define';
import type { AIRegistry } from '../define';
import { routeText } from '../route';
import type { MemoryAIStores } from '../stores';
import {
  fakeCounters,
  fakeJev,
  frameworkTexts,
  freshStores,
  guest,
  contact,
  faq,
  jevAnswer,
  openCart,
  orders,
  other,
  parcelLabel,
  problem,
  secret,
  shopAI,
  user,
} from './aiFixture';

let stores: MemoryAIStores;
let contextId: string;
let counters: ReturnType<typeof fakeCounters>;

async function route(
  text: string,
  jev: ReturnType<typeof fakeJev>['jev'],
  { ai = shopAI(), identity = user }: { ai?: AIRegistry<unknown>; identity?: CallerIdentity } = {}
) {
  return routeText(ai, { contextId, language: 'en', text }, identity, {
    stores,
    platform: null,
    frameworkTexts,
    jev,
    counters,
  });
}

describe('routeText', () => {
  beforeEach(async () => {
    stores = freshStores();
    counters = fakeCounters();
    contextId = await stores.contexts.open(user, null);
  });

  it('asks Jev over the when-true described capabilities and the internal criteria only', async () => {
    stores = freshStores({ disabled: ['faq'], approval: {}, texts: {} });
    contextId = await stores.contexts.open(user, null);
    const { jev, requests } = fakeJev(jevAnswer('problem'));
    expect(await route('my parcel is broken', jev)).toEqual({
      status: 200,
      body: { outcome: 'capability', name: 'problem', confidence: 0.9, _meta: { seq: 1 } },
    });
    const question = requests[0]!.questions.route as { criteria: Record<string, string> };
    // faq disabled, orders/contact without description, secret's when false, openCart a button
    expect(Object.keys(question.criteria)).toEqual(['problem', '@offtopic', '@gibberish', '@abuse']);
    // a complaint about the site or the chat is a report (the app's `bug`), never off topic
    expect(question.criteria['@offtopic']).not.toMatch(/complain/i);
    // jokes are the joke answer's, asked or told (owner 2026-12-08): never claimed by off topic
    expect(question.criteria['@offtopic']).not.toMatch(/joke/i);
    expect(requests[0]!.state).toBe('my parcel is broken');
    expect(stores.log.at(-1)).toMatchObject({ kind: 'route', capability: 'problem', sub: 'u1' });
  });

  it('an api capability is never a candidate, nor a scope button, even with a description and its when true', async () => {
    stores = freshStores({ disabled: [], approval: {}, texts: {}, retentionDays: null, scope: [{ name: 'parcelLabel' }, { name: 'faq' }] });
    contextId = await stores.contexts.open(user, null);
    const ai = shopAI({ capabilities: [faq, problem, orders, secret, contact, openCart, parcelLabel] });
    const { jev, requests } = fakeJev(jevAnswer('@offtopic'));
    const res = await route('print a label for my lines', jev, { ai });
    const question = requests[0]!.questions.route as { criteria: Record<string, string> };
    expect(Object.keys(question.criteria)).not.toContain('parcelLabel');
    expect(res.body).toMatchObject({ outcome: 'offtopic', actions: [{ name: 'faq' }, { name: 'contact' }] });
  });

  it('every route turn keeps its result as sent (no _meta): a reply, a routed capability', async () => {
    const { jev } = fakeJev(jevAnswer('@offtopic'), jevAnswer('problem'));
    const off = await route('weather?', jev);
    if (off.status !== 200) throw new Error(`answered ${off.status}`);
    const { _meta: _seq, ...sent } = off.body;
    expect(stores.log[0]!.message).toEqual(sent);
    expect(sent).toMatchObject({ outcome: 'offtopic', text: 'Not my topic' });
    await route('my parcel is broken', jev);
    expect(stores.log[1]!.message).toEqual({ outcome: 'capability', name: 'problem', confidence: 0.9 });
  });

  it('low confidence: offtopic, never counted', async () => {
    const { jev } = fakeJev(jevAnswer('@abuse', 0.4));
    expect((await route('hmm', jev)).body).toMatchObject({
      outcome: 'offtopic', text: 'Not my topic', typing: true, _meta: { seq: 1 },
    });
    expect(counters.hits.size).toBe(0);
  });

  const actionNames = async (text: string, answer: ReturnType<typeof jevAnswer>, over: Parameters<typeof route>[2] = {}) => {
    const res = await route(text, fakeJev(answer).jev, over);
    if (res.status !== 200 || !('actions' in res.body)) throw new Error('not a reply');
    return res.body.actions.map((a) => a.name);
  };

  it('offtopic carries the scope buttons and contact, gibberish the scope, filtered by their targets\' when; unavailable carries contact only; abuse none', async () => {
    // the scope is [faq, problem, openCart]: the caller may use all three
    expect(await actionNames('hmm', jevAnswer('@abuse', 0.4))).toEqual(['faq', 'problem', 'openCart', 'contact']);
    expect(await actionNames('weather?', jevAnswer('@offtopic'))).toEqual(['faq', 'problem', 'openCart', 'contact']);
    expect(await actionNames('qsdfqsdf', jevAnswer('@gibberish'))).toEqual(['faq', 'problem', 'openCart']);
    expect(await actionNames('insult', jevAnswer('@abuse'))).toEqual([]);
    const { jev } = fakeJev(new Error('down'));
    const res = await route('hello', jev);
    expect(res.body).toMatchObject({ outcome: 'unavailable', actions: [{ name: 'contact' }] });
  });

  it('the scope buttons drop a capability the editor disabled', async () => {
    stores = freshStores({ disabled: ['faq', 'orders'], approval: {}, texts: {} });
    contextId = await stores.contexts.open(user, null);
    expect(await actionNames('weather?', jevAnswer('@offtopic'))).toEqual(['problem', 'openCart', 'contact']);
  });

  it("the editor's published scope replaces the code's; null keeps the code's", async () => {
    stores = freshStores({ disabled: [], approval: {}, texts: {}, retentionDays: null, scope: [{ name: 'contact' }, { name: 'secret' }] });
    contextId = await stores.contexts.open(user, null);
    // secret needs can:admin: filtered like any button
    expect(await actionNames('weather?', jevAnswer('@offtopic'))).toEqual(['contact']);
    stores = freshStores({ disabled: [], approval: {}, texts: {}, retentionDays: null, scope: null });
    contextId = await stores.contexts.open(user, null);
    expect(await actionNames('weather?', jevAnswer('@offtopic'))).toEqual(['faq', 'problem', 'openCart', 'contact']);
  });

  it('a routed capability carries no buttons; a blocked caller only contact', async () => {
    const res = await route('my parcel is broken', fakeJev(jevAnswer('problem')).jev);
    expect(res.body).not.toHaveProperty('actions');
    const tolerated = AI_ROUTE.ABUSE_BLOCK.maxAttempts;
    const { jev } = fakeJev(...Array.from({ length: tolerated + 1 }, () => jevAnswer('@abuse')));
    for (let i = 0; i < tolerated; i++) await route('a', jev);
    expect((await route('b', jev)).body).toMatchObject({ outcome: 'blocked', actions: [{ name: 'contact' }] });
  });

  it('offtopic and abuse are fixed replies; abuse is counted', async () => {
    const { jev } = fakeJev(jevAnswer('@offtopic'), jevAnswer('@abuse'));
    expect((await route('weather?', jev)).body).toMatchObject({ outcome: 'offtopic', text: 'Not my topic' });
    expect((await route('insult', jev)).body).toMatchObject({ outcome: 'abuse', text: 'Stay courteous' });
    expect(counters.hits.get(AI_ROUTE.ABUSE_KEY)).toBe(1);
    expect(stores.log.map((t) => t.outcome)).toEqual(['offtopic', 'abuse']);
    // each logged route answers its turn number in the context
    expect((await route('again', fakeJev(jevAnswer('faq')).jev)).body).toMatchObject({ _meta: { seq: 3 } });
  });

  it('gibberish answers its own text and counts; the hit reaching the block answers blocked, then no Jev call', async () => {
    const tolerated = AI_ROUTE.GIBBERISH_BLOCK.maxAttempts;
    const { jev } = fakeJev(...Array.from({ length: tolerated + 1 }, () => jevAnswer('@gibberish')));
    for (let i = 0; i < tolerated; i++)
      expect((await route('qsdfqsdf', jev)).body).toMatchObject({ outcome: 'gibberish', text: 'Say again?' });
    expect((await route('qsdfqsdf', jev)).body).toMatchObject({ outcome: 'blocked', typing: false, text: 'Blocked' });
    jev.call.mockClear();
    expect((await route('hello', jev)).body).toMatchObject({ outcome: 'blocked' });
    expect(jev.call).not.toHaveBeenCalled();
  });

  it('abuse: the third one blocks', async () => {
    const { jev } = fakeJev(jevAnswer('@abuse'), jevAnswer('@abuse'), jevAnswer('@abuse'));
    await route('a', jev);
    await route('b', jev);
    expect((await route('c', jev)).body).toMatchObject({ outcome: 'blocked' });
  });

  it('a capability over tables: one candidate per table the chat offers and the caller may use, routed with its table', async () => {
    const browse = defineCapability({
      name: 'browse',
      inputSchema: v.object({ table: v.picklist(['products', 'orders', 'notes', 'stock']) }),
      outputSchema: v.object({}),
      annotations: { readOnlyHint: true },
      tables: {
        products: { chat: true },
        orders: { chat: true, when: { fact: 'can:orders:view', op: 'truthy' } },
        notes: { chat: false },
        stock: { chat: true, when: { fact: 'can:admin', op: 'truthy' } },
      },
      handler: async () => ({ resultType: 'complete', structuredContent: {} }),
    });
    const messages = {
      en: Object.fromEntries(
        ['products', 'orders', 'notes', 'stock'].map((table) => [`capability.browse.${table}.description`, `Listing ${table}`])
      ),
    };
    const ai = shopAI({
      capabilities: [faq, browse, contact],
      welcome: [{ id: 'guest', text: 'welcome.guest', actions: [] }],
      scope: [],
      messages,
    });
    stores = freshStores({ disabled: ['browse.orders'], approval: {}, texts: {} });
    contextId = await stores.contexts.open(user, null);
    const { jev, requests } = fakeJev(jevAnswer('browse.products'));
    const res = await route('show me your products', jev, { ai });
    const question = requests[0]!.questions.route as { criteria: Record<string, string> };
    // orders switched off, notes kept out of the chat, stock's when false
    expect(Object.keys(question.criteria)).toEqual(['faq', 'browse.products', '@offtopic', '@gibberish', '@abuse']);
    expect(question.criteria['browse.products']).toBe('Listing products');
    expect(res.body).toEqual({
      outcome: 'capability',
      name: 'browse',
      arguments: { table: 'products' },
      confidence: 0.9,
      _meta: { seq: 1 },
    });
    expect(stores.log.at(-1)).toMatchObject({ kind: 'route', capability: 'browse.products' });
  });

  it('Jev down: the fallback classifier routes', async () => {
    const fallback = vi.fn(async () => ({ target: 'faq', confidence: 0.8 }));
    const { jev } = fakeJev(new Error('Jev 503'));
    const res = await route('delivery time?', jev, { ai: shopAI({ jev: { model: 'jev-test', fallback } }) });
    expect(res.body).toMatchObject({ outcome: 'capability', name: 'faq', confidence: 0.8 });
    expect(fallback.mock.calls[0]![0].candidates.map((c: { id: string }) => c.id)).toContain('faq');
  });

  it('Jev down and no fallback (or it fails, or names no criterion): unavailable + contact', async () => {
    const { jev } = fakeJev(new Error('down'), new Error('down'), new Error('down'));
    expect((await route('hello', jev)).body).toEqual({
      outcome: 'unavailable',
      text: 'Unavailable',
      actions: [{ name: 'contact', title: 'contact title' }],
      typing: true,
      _meta: { seq: 1 },
    });
    const failing = shopAI({ jev: { model: 'jev-test', fallback: async () => { throw new Error('x'); } } });
    expect((await route('hello', jev, { ai: failing })).body).toMatchObject({ outcome: 'unavailable' });
    const lying = shopAI({ jev: { model: 'jev-test', fallback: async () => ({ target: 'secret', confidence: 1 }) } });
    expect((await route('hello', jev, { ai: lying })).body).toMatchObject({ outcome: 'unavailable' });
  });

  it('session cap: the last allowed message closes typing and says why (limit); past it, 429 session-cap-reached without Jev', async () => {
    const ai = shopAI({ sessionCap: 2 });
    const { jev } = fakeJev(jevAnswer('@offtopic'), jevAnswer('@offtopic'));
    const one = await route('one', jev, { ai });
    expect(one.body).toMatchObject({ typing: true });
    expect((one.body as { limit?: string }).limit).toBeUndefined();
    expect((await route('two', jev, { ai })).body).toMatchObject({ typing: false, limit: 'session-cap-reached' });
    expect(await route('three', jev, { ai })).toMatchObject({ status: 429, body: { code: 'session-cap-reached' } });
    expect(jev.call).toHaveBeenCalledTimes(2);
  });

  it('session cap reached by a routed capability: its result carries the limit', async () => {
    const ai = shopAI({ sessionCap: 1 });
    const { jev } = fakeJev(jevAnswer('faq'));
    expect((await route('shipping times?', jev, { ai })).body).toMatchObject({
      outcome: 'capability',
      limit: 'session-cap-reached',
    });
  });

  it('refuses: typing closed by its condition (403), another caller\'s context (403), too long (400)', async () => {
    const { jev } = fakeJev();
    const guestContext = await stores.contexts.open(guest, null);
    expect(
      (await routeText(shopAI(), { contextId: guestContext, language: 'en', text: 'hi' }, guest, {
        stores, platform: null, frameworkTexts, jev, counters, spend: async () => true,
      })).status
    ).toBe(403);
    expect(await route('hi', jev, { identity: other })).toMatchObject({ status: 403, body: { code: 'permission-denied' } });
    expect((await route('x'.repeat(301), jev)).status).toBe(400);
    expect((await route('   ', jev)).status).toBe(400);
    expect(jev.call).not.toHaveBeenCalled();
  });
});
