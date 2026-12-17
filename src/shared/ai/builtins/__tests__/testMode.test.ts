// packages/functions/src/shared/ai/builtins/__tests__/testMode.test.ts
// The admin's test mode (decision 2026-12-13-ai-admin-console D7) on list, route and a call:
// - refused (403) to a non-tester, through MCP, with `act`, and when the app names no testers;
//   an unknown persona is a 400;
// - a persona's facts drive every `when` (a fact it leaves unset denies), the identity staying the
//   tester's; without a persona, the tester's own facts;
// - `draft` serves the draft settings (switches, texts);
// - a write never runs: no handler, task, mail, report or idempotency record; it says what it
//   would have done, and the debug carries its input;
// - the debug line (persona, settings, gates, texts, welcome, route candidates and pick);
// - test turns are logged flagged, out of stats, unanswered and History (the inbox: the
//   conversations view's SQL, the entities' test), never acted;
//   the abuse and gibberish counters are not touched.

import * as v from 'valibot';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_BOT_SETTINGS } from '@donotdev/core/server';
import type { AITestDebug, CallerIdentity, ListResult, RouteResult } from '@donotdev/core/server';

import { defineCapability } from '../../capabilities/define';
import type { AIDefinition, Capability } from '../../capabilities/define';
import { listFor } from '../../capabilities/list';
import { routeText } from '../../capabilities/route';
import { bug } from '../bug';
import {
  ADMIN,
  choice,
  fakeMail,
  frameworkTexts,
  harness,
  jevResult,
  staff,
  t,
  user,
} from './builtinsFixture';

const SIGNED_IN = { fact: 'can:signed-in', op: 'truthy' } as const;

const ordersHandler = vi.fn(async () => ({ resultType: 'complete' as const, structuredContent: { text: 'Your orders' } }));
const orders = defineCapability({
  name: 'orders',
  description: 'Looking up what the visitor ordered',
  when: SIGNED_IN,
  inputSchema: v.object({}),
  outputSchema: v.object({ text: v.string() }),
  annotations: { readOnlyHint: true },
  handler: ordersHandler,
});

const secret = defineCapability({
  name: 'secret',
  description: 'Admin things',
  when: ADMIN,
  inputSchema: v.object({}),
  outputSchema: v.object({ text: v.string() }),
  annotations: { readOnlyHint: true },
  handler: async () => ({ resultType: 'complete' as const, structuredContent: { text: 'secret' } }),
});

/** Read-only, for callers with orders: a count no persona sets. */
const bigOrders = defineCapability({
  name: 'bigOrders',
  when: { fact: 'orderCount', op: 'gt', value: 0 },
  inputSchema: v.object({}),
  outputSchema: v.object({ text: v.string() }),
  annotations: { readOnlyHint: true },
  handler: async () => ({ resultType: 'complete' as const, structuredContent: { text: 'big' } }),
});

const refundHandler = vi.fn(async (input: { amount: number }) => ({
  resultType: 'complete' as const,
  structuredContent: { refunded: input.amount },
}));
/** A money write: manual approval by default in code. */
const refund = defineCapability({
  name: 'refund',
  when: SIGNED_IN,
  inputSchema: v.object({ amount: v.number() }),
  outputSchema: v.object({ refunded: v.number() }),
  annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  approval: { ttlMs: 3_600_000, default: 'manual' },
  handler: refundHandler,
});

const MESSAGES = {
  en: {
    'shop.member': 'Welcome back',
    'shop.hello': 'Hello',
    'shop.persona.guest': 'Guest',
    'shop.persona.member': 'Member',
    'capability.orders.title': 'Orders',
    'capability.secret.title': 'Secret',
    'capability.bigOrders.title': 'Big orders',
    'capability.refund.title': 'Refund',
  },
};

const DEFINITION: Partial<AIDefinition<unknown>> = {
  facts: { orderCount: { type: 'number', condition: 'fact.orderCount', resolve: async () => 5 } },
  welcome: [
    { id: 'member', when: SIGNED_IN, text: 'shop.member', actions: [{ name: 'orders' }] },
    { id: 'all', text: 'shop.hello' },
  ],
  typing: SIGNED_IN,
  personas: [
    { id: 'guest', label: 'shop.persona.guest', facts: { 'can:signed-in': false, 'can:admin': false } },
    { id: 'member', label: 'shop.persona.member', facts: { 'can:signed-in': true, 'can:admin': false } },
  ],
  testers: ADMIN,
  messages: MESSAGES,
};

const AS_GUEST = { persona: 'guest', draft: false };
const AS_MEMBER = { persona: 'member', draft: false };

function app(extra: readonly Capability[] = [], over: Partial<AIDefinition<unknown>> = {}) {
  return harness([orders, secret, bigOrders, refund, ...extra], { ...DEFINITION, ...over });
}

type App = ReturnType<typeof app>;

const list = (h: App, identity: CallerIdentity, test?: { persona?: string; draft: boolean }) =>
  listFor(h.ai, { contextId: null, language: 'en', ...(test ? { test } : {}) }, identity, {
    stores: h.stores,
    platform: null,
    frameworkTexts,
  });

const listed = async (h: App, identity: CallerIdentity, test?: { persona?: string; draft: boolean }) => {
  const res = await list(h, identity, test);
  if (res.status !== 200) throw new Error(`list answered ${res.status}`);
  return res.body as ListResult;
};

const debugOf = (body: unknown) => (body as { _meta: { debug: AITestDebug } })._meta.debug;

beforeEach(() => {
  ordersHandler.mockClear();
  refundHandler.mockClear();
});

describe('who may test', () => {
  it('a non-tester, an agent (MCP or act) and an app without testers are refused 403; nothing runs', async () => {
    const h = app();
    const userCtx = await h.open(user);
    expect(await h.run(user, userCtx, 'orders', {}, { test: AS_MEMBER })).toMatchObject({
      status: 403,
      body: { code: 'permission-denied' },
    });
    expect((await list(h, user, AS_MEMBER)).status).toBe(403);

    const ctx = await h.open(staff);
    expect((await h.run(staff, ctx, 'orders', {}, { test: AS_MEMBER, channel: 'mcp' })).status).toBe(403);
    const agent: CallerIdentity = { sub: 'a1', act: { sub: 'agent-1' } };
    expect((await h.run(agent, ctx, 'orders', {}, { test: AS_MEMBER })).status).toBe(403);
    expect((await list(h, agent, AS_MEMBER)).status).toBe(403);

    const untested = app([], { testers: undefined });
    const staffCtx = await untested.open(staff);
    expect((await untested.run(staff, staffCtx, 'orders', {}, { test: AS_MEMBER })).status).toBe(403);
    expect((await list(untested, staff, AS_MEMBER)).status).toBe(403);
    expect(ordersHandler).not.toHaveBeenCalled();
    expect(h.stores.log).toHaveLength(0);
  });

  it('an unknown persona is a 400', async () => {
    const h = app();
    const ctx = await h.open(staff);
    expect(await h.run(staff, ctx, 'orders', {}, { test: { persona: 'nobody', draft: false } })).toMatchObject({
      status: 400,
    });
    expect((await list(h, staff, { persona: 'nobody', draft: false })).status).toBe(400);
  });
});

describe("a persona's facts", () => {
  it('drive every when of list: capabilities, welcome, typing; the tester alone sees their own', async () => {
    const h = app();
    const own = await listed(h, staff, { draft: false });
    expect(own.capabilities.map((c) => c.name)).toEqual(['orders', 'secret', 'bigOrders', 'refund']);

    const asGuest = await listed(h, staff, AS_GUEST);
    expect(asGuest.capabilities.map((c) => c.name)).toEqual([]);
    expect(asGuest.welcome.text).toBe('Hello');
    expect(asGuest.typing).toBe(false);

    const asMember = await listed(h, staff, AS_MEMBER);
    // bigOrders names orderCount, which the persona leaves unset: denied, never guessed
    expect(asMember.capabilities.map((c) => c.name)).toEqual(['orders', 'refund']);
    expect(asMember.welcome).toEqual({ text: 'Welcome back', actions: [{ name: 'orders', title: 'Orders' }] });

    const debug = debugOf(asMember);
    expect(debug).toMatchObject({ persona: 'member', settings: 'published', welcome: 'member' });
    expect(debug.capabilities).toContainEqual({ name: 'secret', when: 'can:admin', disabled: false, allowed: false });
    expect(debug.capabilities).toContainEqual({ name: 'bigOrders', when: 'orderCount > 0', disabled: false, allowed: false });
    expect(debug.texts).toEqual(expect.arrayContaining(['shop.member', 'capability.orders.title']));
    // outside test: no debug
    expect((await listed(h, staff)) as { _meta?: unknown }).not.toHaveProperty('_meta');
  });

  it('a call: the persona decides the gate; the identity and data stay the tester\'s', async () => {
    const h = app();
    const ctx = await h.open(staff);
    expect((await h.run(staff, ctx, 'secret', {}, { test: AS_MEMBER })).status).toBe(403);
    expect((await h.run(staff, ctx, 'secret', {}, { key: null })).status).toBe(200);

    const res = await h.run(staff, ctx, 'orders', {}, { test: AS_MEMBER, key: null });
    expect(res.status).toBe(200);
    const handlerCtx = (ordersHandler.mock.calls[0] as unknown as [unknown, {
      caller: { sub: string | null; facts: Record<string, unknown> };
      permissions: () => Promise<readonly string[]>;
    }])[1];
    expect(handlerCtx.caller.sub).toBe('a1');
    expect(handlerCtx.caller.facts['can:signed-in']).toBe(true);
    // the persona's permissions, not the tester's admin
    expect(await handlerCtx.permissions()).toEqual(['signed-in']);
    expect(debugOf(res.body)).toMatchObject({
      persona: 'member',
      call: { name: 'orders', input: {}, blocked: false, output: { resultType: 'complete', structuredContent: { text: 'Your orders' } } },
    });
  });
});

describe('draft settings', () => {
  it('test with draft serves the draft (switches, texts); without, the published ones', async () => {
    const h = app();
    await h.stores.settings.publish({ settings: DEFAULT_BOT_SETTINGS, note: 'v1', author: 'a1', at: new Date().toISOString() });
    await h.stores.settings.saveDraft({
      ...DEFAULT_BOT_SETTINGS,
      disabled: ['orders'],
      texts: { en: { 'shop.member': 'Draft welcome' } },
    });
    const draft = await listed(h, staff, { persona: 'member', draft: true });
    expect(draft.capabilities.map((c) => c.name)).toEqual(['refund']);
    expect(draft.welcome.text).toBe('Draft welcome');
    expect(debugOf(draft)).toMatchObject({ settings: 'draft' });
    expect(debugOf(draft).capabilities).toContainEqual({ name: 'orders', when: 'can:signed-in', disabled: true, allowed: false });

    const published = await listed(h, staff, AS_MEMBER);
    expect(published.capabilities.map((c) => c.name)).toEqual(['orders', 'refund']);
    expect(published.welcome.text).toBe('Welcome back');
    expect((await listed(h, staff)).welcome.text).toBe('Welcome back');

    const ctx = await h.open(staff);
    expect((await h.run(staff, ctx, 'orders', {}, { test: { persona: 'member', draft: true } })).status).toBe(403);
    expect((await h.run(staff, ctx, 'orders', {}, { test: AS_MEMBER })).status).toBe(200);
  });
});

describe('writes in test', () => {
  it('never run: no handler, task or idempotency record; the answer says what it would have done', async () => {
    const h = app();
    const ctx = await h.open(staff);
    const res = await h.run(staff, ctx, 'refund', { amount: 12 }, { test: AS_MEMBER, key: 'k-same' });
    expect(res.body).toMatchObject({
      resultType: 'complete',
      structuredContent: { text: t('capability.testMode.blocked').replace('{{name}}', 'Refund') },
    });
    expect(debugOf(res.body)).toMatchObject({
      call: { name: 'refund', input: { amount: 12 }, output: null, blocked: true },
    });
    expect(refundHandler).not.toHaveBeenCalled();
    expect(h.stores.taskRows.size).toBe(0);
    // no key taken: the same key with another input is not a reuse
    expect((await h.run(staff, ctx, 'refund', { amount: 99 }, { test: AS_MEMBER, key: 'k-same' })).status).toBe(200);
    // the key is still free for a live call (code default: manual, so a task)
    expect((await h.run(staff, ctx, 'refund', { amount: 12 }, { key: 'k-same' })).body).toMatchObject({ resultType: 'task' });
  });

  it('send no mail and file no report', async () => {
    const m = fakeMail();
    const h = app([bug({ notify: m.mail })]);
    const ctx = await h.open(staff);
    const res = await h.run(staff, ctx, 'bug', { text: 'button dead', page: '/cart', appVersion: '1.0.0' }, { test: AS_MEMBER });
    expect(res.status).toBe(200);
    expect(m.sent).toEqual([]);
    expect(h.stores.reportRows).toEqual([]);
  });
});

describe('route in test', () => {
  it("the persona's candidates; counters untouched; the debug has candidates and pick", async () => {
    const h = app();
    const ctx = await h.open(staff);
    const counters = { blocked: vi.fn(async () => false), count: vi.fn(async () => true) };
    h.answer(jevResult({ route: choice('@abuse') }));
    const res = await routeText(h.ai, { contextId: ctx, language: 'en', text: 'you idiot', test: AS_MEMBER }, staff, {
      stores: h.stores,
      platform: null,
      frameworkTexts,
      jev: h.jev,
      counters,
      spend: h.spend,
    });
    expect(res.status).toBe(200);
    expect(res.body as RouteResult).toMatchObject({ outcome: 'abuse' });
    expect(counters.blocked).not.toHaveBeenCalled();
    expect(counters.count).not.toHaveBeenCalled();
    const debug = debugOf(res.body);
    expect(debug.route?.candidates).toContain('orders');
    expect(debug.route?.candidates).not.toContain('secret');
    expect(debug.route?.pick).toEqual({ target: '@abuse', confidence: 0.9 });
    expect(h.stores.log.at(-1)).toMatchObject({ kind: 'route', test: true });

    // a persona whose typing is closed: refused like a real guest
    const closed = await routeText(h.ai, { contextId: ctx, language: 'en', text: 'hi', test: AS_GUEST }, staff, {
      stores: h.stores,
      platform: null,
      frameworkTexts,
      jev: h.jev,
      counters,
      spend: h.spend,
    });
    expect(closed.status).toBe(403);
  });
});

describe('test turns', () => {
  it('are logged flagged, out of stats, unanswered, the inbox and History, and never acted', async () => {
    const h = app();
    const live = await h.open(staff);
    await h.run(staff, live, 'orders', {}, { key: null });
    const tested = await h.open(staff);
    await h.run(staff, tested, 'orders', {}, { key: null, test: AS_MEMBER });
    await h.stores.turns.append({
      contextId: tested,
      at: new Date().toISOString(),
      kind: 'route',
      capability: null,
      sub: 'a1',
      actor: null,
      language: 'en',
      status: 200,
      resultType: null,
      code: null,
      outcome: 'offtopic',
      text: 'weather?',
      reply: 'Not my topic',
      message: { outcome: 'offtopic', text: 'Not my topic', actions: [], typing: true },
      test: true,
    });
    expect(h.stores.log.map((turn) => turn.test ?? false)).toEqual([false, true, true]);

    const since = new Date(Date.now() - 86_400_000 * 365).toISOString();
    const until = new Date(Date.now() + 86_400_000 * 365).toISOString();
    expect(await h.stores.turns.stats(since, until)).toMatchObject({ conversations: 1, calls: 1, routes: 0 });
    expect(await h.stores.turns.unanswered(since, until, 10)).toEqual([]);
    const past = await h.stores.turns.history('a1', 10);
    expect(past.map((c) => c.contextId)).toEqual([live]);
    // the tested conversation is never the one continued
    expect(await h.stores.contexts.continued('a1', tested)).toBe(live);
  });
});
