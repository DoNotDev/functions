// packages/functions/src/shared/ai/capabilities/__tests__/list.test.ts
// ai/list: the first welcome whose when holds, typing (condition + session cap), capabilities
// disabled or when-false hidden, the client's fills only, scope filtered, and the context rule:
// resume your own, a signed-in caller adopts a live guest context, another caller's or an expired
// guest's gets a new one. Signed in, `resume` continues the conversation they acted in, with its
// last turns as sent; « New » (`restart`) is acted at once; a guest never reads turns back. An
// agent (`act`) never gets a capability not offered on mcp. One kept out of the chat is never a
// card, nor a button, for anyone.

import { AI_LIMITS } from '@donotdev/core/server';
import type { CallerIdentity, ListRequest, ListResult } from '@donotdev/core/server';
import * as v from 'valibot';
import { beforeEach, describe, expect, it } from 'vitest';

import { defineCapability } from '../define';
import { listFor } from '../list';
import type { AITurn, MemoryAIStores } from '../stores';
import {
  clock,
  contact,
  faq,
  frameworkTexts,
  freshStores,
  guest,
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

async function list(
  identity: CallerIdentity,
  contextId: string | null = null,
  ai = shopAI(),
  outputSchemas?: boolean
) {
  const res = await listFor(ai, { contextId, language: 'en', ...(outputSchemas ? { outputSchemas } : {}) }, identity, {
    stores,
    platform: null,
    frameworkTexts,
  });
  if (res.status !== 200) throw new Error(`list answered ${res.status}`);
  return res.body;
}

const names = (result: ListResult) => result.capabilities.map((c) => c.name);

/** `ai/list` with the store's flags (`restart`, `resume`). */
async function listWith(identity: CallerIdentity, request: Partial<ListRequest>) {
  const res = await listFor(shopAI(), { contextId: null, language: 'en', ...request }, identity, {
    stores,
    platform: null,
    frameworkTexts,
    now: () => new Date(clock.at),
  });
  if (res.status !== 200) throw new Error(`list answered ${res.status}`);
  return res.body;
}

/** A typed text the router answered off topic: an act, its answer as sent. */
const typed = (contextId: string, text: string, sub: string | null = 'u1'): AITurn => ({
  contextId,
  at: new Date(clock.at).toISOString(),
  kind: 'route',
  capability: null,
  sub,
  actor: null,
  language: 'en',
  status: 200,
  resultType: null,
  code: null,
  outcome: 'offtopic',
  text,
  reply: 'Not my topic',
  message: { outcome: 'offtopic', text: 'Not my topic', actions: [], typing: true },
});

/** A rating or History call: the widget's own, no message, no act. */
const widget = (contextId: string): AITurn => ({
  contextId,
  at: new Date(clock.at).toISOString(),
  kind: 'call',
  capability: 'history',
  sub: 'u1',
  actor: null,
  language: 'en',
  status: 200,
  resultType: 'complete',
  code: null,
  text: null,
  reply: null,
  message: null,
});

describe('listFor', () => {
  beforeEach(() => {
    clock.at = Date.parse('2026-12-09T10:00:00Z');
    stores = freshStores();
  });

  it('guest: last welcome, typing closed, gated capabilities hidden, browser capability as a button', async () => {
    const result = await list(guest);
    expect(result.welcome).toEqual({ text: 'Hello', actions: [{ name: 'faq', title: 'Ask us' }] });
    expect(result.typing).toBe(false);
    expect(names(result)).toEqual(['faq', 'orders', 'contact', 'openCart']);
    expect(result.capabilities.find((c) => c.name === 'openCart')).toMatchObject({ browser: true });
    expect(result.settings).toEqual({
      invalidAnswerLimit: AI_LIMITS.INVALID_ANSWER_LIMIT,
      textMax: AI_LIMITS.TEXT_MAX,
      historyItemsMax: AI_LIMITS.HISTORY_ITEMS_MAX,
      historyTextMax: AI_LIMITS.HISTORY_TEXT_MAX,
      formats: {},
    });
  });

  it("publishes the app's named formats (name → pattern) for the store's comfort check", async () => {
    const ai = shopAI({ formats: { orderNumber: { pattern: '^KB-\\d{3}$' } } });
    expect((await list(guest, null, ai)).settings.formats).toEqual({ orderNumber: '^KB-\\d{3}$' });
  });

  it('signed-in: first welcome whose when holds, its actions filtered by when, typing open', async () => {
    const result = await list(user);
    // secret needs can:admin, which the app does not grant
    expect(result.welcome).toEqual({ text: 'Welcome back', actions: [{ name: 'orders', title: 'orders title' }] });
    expect(result.typing).toBe(true);
    expect(names(result)).toEqual(['faq', 'problem', 'orders', 'contact', 'openCart']);
  });

  it("the editor's published welcome buttons replace a variant's, by its id; its when and text stay the code's", async () => {
    stores = freshStores({
      disabled: [],
      approval: {},
      texts: {},
      retentionDays: null,
      welcome: { member: [{ name: 'contact' }, { name: 'faq', title: 'welcome.askUs' }] },
    });
    expect((await list(user)).welcome).toEqual({
      text: 'Welcome back',
      actions: [{ name: 'contact', title: 'contact title' }, { name: 'faq', title: 'Ask us' }],
    });
    // a variant the override does not name keeps the code's buttons
    expect((await list(guest)).welcome).toEqual({ text: 'Hello', actions: [{ name: 'faq', title: 'Ask us' }] });
  });

  it('cards: client fills only (fact fills are the server\'s), localized title', async () => {
    const result = await list(user);
    const problemCard = result.capabilities.find((c) => c.name === 'problem')!;
    expect(problemCard.fill).toEqual({});
    expect(Object.keys(problemCard.inputSchema.properties as object)).toEqual(['text']);
    expect(problemCard.title).toBe('problem title');
    expect(result.capabilities.find((c) => c.name === 'faq')!.fill).toEqual({ question: 'message' });
  });

  it('cards: output schemas only when asked (the screens), never for a browser capability', async () => {
    // the chat's list (every widget open) carries none
    expect((await list(user)).capabilities.every((c) => c.outputSchema === undefined)).toBe(true);
    const result = await list(user, null, shopAI(), true);
    const problemCard = result.capabilities.find((c) => c.name === 'problem')!;
    expect(problemCard.outputSchema).toMatchObject({ type: 'object' });
    expect(result.capabilities.find((c) => c.name === 'openCart')!.outputSchema).toBeUndefined();
  });

  it('a capability not offered on mcp: listed to a person, never to an agent (act)', async () => {
    const settle = defineCapability({
      name: 'settle',
      inputSchema: v.object({}),
      outputSchema: v.object({}),
      annotations: { readOnlyHint: true },
      offeredOn: ['chat', 'button', 'api'],
      handler: async () => ({ resultType: 'complete', structuredContent: {} }),
    });
    const ai = shopAI({
      capabilities: [faq, problem, orders, secret, contact, openCart, settle],
      messages: { en: { 'capability.settle.title': 'Settle' } },
    });
    expect(names(await list(user, null, ai))).toContain('settle');
    expect(names(await list({ ...user, act: { sub: 'agent-1' } }, null, ai))).not.toContain('settle');
  });

  it('a capability offered on api and mcp only: never a card (chat or screens), nor a button, even to its allowed caller or an agent', async () => {
    stores = freshStores({ disabled: [], approval: {}, texts: {}, retentionDays: null, welcome: { member: [{ name: 'parcelLabel' }, { name: 'orders' }] } });
    const ai = shopAI({ capabilities: [faq, problem, orders, secret, contact, openCart, parcelLabel] });
    // u1 holds orders:view: parcelLabel's when holds for them
    const result = await list(user, null, ai, true);
    expect(names(result)).not.toContain('parcelLabel');
    expect(result.welcome.actions.map((a) => a.name)).toEqual(['orders']);
    expect(names(await list({ ...user, act: { sub: 'agent-1' } }, null, ai))).not.toContain('parcelLabel');
  });

  it('disabled by the editor: hidden, also from actions', async () => {
    stores = freshStores({ disabled: ['faq', 'orders'], approval: {}, texts: {} });
    const result = await list(user);
    expect(names(result)).not.toContain('faq');
    expect(result.welcome.actions).toEqual([]);
    expect(result).not.toHaveProperty('scope');
  });

  it('typing closes once the context reached the session cap, and says so (limit)', async () => {
    const ai = shopAI({ sessionCap: 2 });
    const { contextId, limit } = await list(user, null, ai);
    expect(limit).toBeUndefined();
    for (let i = 0; i < 2; i++)
      await stores.turns.append({
        contextId, at: '', kind: 'route', capability: null, sub: 'u1', actor: null,
        language: 'en', status: 200, resultType: null, code: null,
      });
    expect(await list(user, contextId, ai)).toMatchObject({ typing: false, limit: 'session-cap-reached' });
    // a new conversation types again
    expect(await list(user, null, ai)).toMatchObject({ typing: true });
    expect((await list(user, null, ai)).limit).toBeUndefined();
  });

  it('a requested context: own resumed, guest adopted on sign-in, another caller\'s replaced', async () => {
    const { contextId: guestContext } = await list(guest);
    expect((await list(guest, guestContext)).contextId).toBe(guestContext);
    // sign-in: the live guest context becomes the account's
    expect((await list(user, guestContext)).contextId).toBe(guestContext);
    expect(await stores.contexts.check(guestContext, user)).toBe(true);
    expect(await stores.contexts.check(guestContext, guest)).toBe(false);
    // another account presenting it gets a new context
    const theirs = await list(other, guestContext);
    expect(theirs.contextId).not.toBe(guestContext);
  });

  it('an expired guest context (30 idle minutes) is replaced, not adopted', async () => {
    const { contextId } = await list(guest);
    clock.at += AI_LIMITS.GUEST_CONTEXT_IDLE_MS + 1;
    expect((await list(guest, contextId)).contextId).not.toBe(contextId);
    expect((await list(user, contextId)).contextId).not.toBe(contextId);
  });

  it('resume (signed in): the latest conversation they acted in, its last turns as sent, capped; one only opened is not continued', async () => {
    const { contextId: acted } = await list(user);
    for (let i = 1; i <= AI_LIMITS.CONVERSATION_RESUME_MAX + 2; i++)
      await stores.turns.append(typed(acted, `said ${i}`));
    await stores.turns.rate(acted, AI_LIMITS.CONVERSATION_RESUME_MAX + 2, 'up');
    // opened since, with only the widget's own call (History): no act
    const { contextId: opened } = await list(user);
    await stores.turns.append(widget(opened));
    const result = await listWith(user, { contextId: opened, resume: true });
    expect(result.contextId).toBe(acted);
    const turns = result.turns!;
    expect(turns).toHaveLength(AI_LIMITS.CONVERSATION_RESUME_MAX);
    // the latest ones, oldest first
    expect(turns[0]).toMatchObject({ seq: 3, text: 'said 3' });
    expect(turns.at(-1)).toEqual({
      seq: AI_LIMITS.CONVERSATION_RESUME_MAX + 2,
      at: new Date(clock.at).toISOString(),
      text: `said ${AI_LIMITS.CONVERSATION_RESUME_MAX + 2}`,
      capability: null,
      message: { outcome: 'offtopic', text: 'Not my topic', actions: [], typing: true },
      rating: 'up',
    });
    // without resume: the requested context as before, no turns
    const plain = await list(user, opened);
    expect(plain.contextId).toBe(opened);
    expect(plain.turns).toBeUndefined();
  });

  it('resume: the requested context when they acted in it, whatever their newer conversation; none acted: the one issued, no turns', async () => {
    const first = await listWith(user, { resume: true });
    expect(first.turns).toEqual([]);
    const { contextId: older } = await list(user);
    await stores.turns.append(typed(older, 'older'));
    const { contextId: newer } = await list(user);
    await stores.turns.append(typed(newer, 'newer'));
    const result = await listWith(user, { contextId: older, resume: true });
    expect(result.contextId).toBe(older);
    expect(result.turns!.map((t) => t.text)).toEqual(['older']);
    // nothing requested: the latest
    expect((await listWith(user, { resume: true })).contextId).toBe(newer);
  });

  it('« New » (restart): a new context the visitor acted in, continued by the next resume though nothing was said', async () => {
    const { contextId: before } = await list(user);
    await stores.turns.append(typed(before, 'hello'));
    const fresh = await listWith(user, { contextId: before, restart: true });
    expect(fresh.contextId).not.toBe(before);
    const resumed = await listWith(user, { resume: true });
    expect(resumed.contextId).toBe(fresh.contextId);
    expect(resumed.turns).toEqual([]);
  });

  it('sign-in: a guest conversation the guest acted in is adopted and continued; one only opened is not', async () => {
    const { contextId: guestActed } = await list(guest);
    await stores.turns.append(typed(guestActed, 'as a guest', null));
    const { contextId: account } = await list(user);
    await stores.turns.append(typed(account, 'on my phone'));
    const claimed = await listWith(user, { contextId: guestActed, resume: true });
    expect(claimed.contextId).toBe(guestActed);
    expect(claimed.turns!.map((t) => t.text)).toEqual(['as a guest']);
    const { contextId: guestOpened } = await list(guest);
    expect((await listWith(user, { contextId: guestOpened, resume: true })).contextId).toBe(account);
  });

  it("resume never reads another caller's conversation; a guest gets no turns", async () => {
    const { contextId: theirs } = await list(user);
    await stores.turns.append(typed(theirs, 'private'));
    const intruder = await listWith(other, { contextId: theirs, resume: true });
    expect(intruder.contextId).not.toBe(theirs);
    expect(intruder.turns).toEqual([]);
    const { contextId: guestContext } = await list(guest);
    await stores.turns.append(typed(guestContext, 'as a guest', null));
    const asGuest = await listWith(guest, { contextId: guestContext, resume: true });
    expect(asGuest.contextId).toBe(guestContext);
    expect(asGuest.turns).toBeUndefined();
    expect(await listWith(guest, { contextId: theirs, resume: true })).not.toMatchObject({ contextId: theirs });
  });

  it('malformed body: 400', async () => {
    const res = await listFor(shopAI(), { contextId: 3, language: 'en' }, guest, {
      stores,
      platform: null,
      frameworkTexts,
    });
    expect(res).toMatchObject({ status: 400, body: { code: 'invalid-argument' } });
  });
});
