// packages/functions/src/shared/ai/capabilities/__tests__/aiFixture.ts
// Shared fixture of the W2 endpoint tests: one shop AI (faq read-only with a description,
// problem writing and gated by can:orders:view, orders without description, admin-only secret,
// contact, a browser openCart; an API-only parcelLabel, out of the default list), the app's can() over a mutable grant list, framework texts, a
// clock, a fake Jev and per-caller escalation counters.

import * as v from 'valibot';
import { vi } from 'vitest';

import type { CallerIdentity, JevRequest } from '@donotdev/core/server';

import type { JevCallResult } from '../../jev';
import { defineAI, defineBrowserCapability, defineCapability } from '../define';
import type { AIDefinition, AIRegistry } from '../define';
import type { RouteCounters } from '../route';
import { createMemoryAIStores } from '../stores';
import type { BotSettings, MemoryAIStores } from '../stores';

export const guest: CallerIdentity = { sub: null };
export const user: CallerIdentity = { sub: 'u1' };
export const other: CallerIdentity = { sub: 'u2' };

/** What the app's can() grants, per caller sub ('' = guest). */
export const grants = new Map<string, string[]>();

export const clock = { at: Date.parse('2026-12-09T10:00:00Z') };
export const now = () => new Date(clock.at);

const empty = v.object({});
const done = async () => ({ resultType: 'complete' as const, structuredContent: {} });

export const faq = defineCapability({
  name: 'faq',
  description: 'A general question about the service',
  inputSchema: v.object({ question: v.optional(v.string()) }),
  outputSchema: empty,
  annotations: { readOnlyHint: true },
  fill: { question: 'message' },
  handler: done,
});

export const problem = defineCapability({
  name: 'problem',
  description: 'Reporting a problem with something they bought',
  inputSchema: v.object({ text: v.pipe(v.string(), v.maxLength(100)), count: v.number() }),
  outputSchema: v.object({ received: v.literal(true) }),
  annotations: { readOnlyHint: false, destructiveHint: false },
  when: { fact: 'can:orders:view', op: 'truthy' },
  fill: { count: { fact: 'orderCount' } },
  handler: async () => ({ resultType: 'complete', structuredContent: { received: true } }),
});

export const orders = defineCapability({
  name: 'orders',
  inputSchema: empty,
  outputSchema: empty,
  annotations: { readOnlyHint: true },
  handler: done,
});

export const secret = defineCapability({
  name: 'secret',
  description: 'Admin things',
  inputSchema: empty,
  outputSchema: empty,
  annotations: { readOnlyHint: true },
  when: { fact: 'can:admin', op: 'truthy' },
  handler: done,
});

export const contact = defineCapability({
  name: 'contact',
  inputSchema: empty,
  outputSchema: empty,
  annotations: { readOnlyHint: true },
  handler: done,
});

export const openCart = defineBrowserCapability({ name: 'openCart' });

/**
 * An API-only write (`api`, not in `shopAI` by default): a list and a nested object the chat
 * cannot ask, a manual approval, gated by can:orders:view.
 */
export const parcelLabel = defineCapability({
  name: 'parcelLabel',
  description: 'Creating a parcel label for order lines',
  inputSchema: v.object({
    lineIds: v.pipe(v.array(v.pipe(v.string(), v.uuid())), v.minLength(1)),
    box: v.object({ length: v.number(), width: v.number(), height: v.number() }),
  }),
  outputSchema: v.object({ labelId: v.string() }),
  annotations: { readOnlyHint: false, destructiveHint: false },
  when: { fact: 'can:orders:view', op: 'truthy' },
  approval: { ttlMs: 86_400_000, default: 'manual' },
  api: true,
  handler: async () => ({ resultType: 'complete', structuredContent: { labelId: 'L1' } }),
});

/**
 * The shop AI, with overrides of its definition.
 *
 * @param over - Definition fields to replace
 * @returns The registry
 */
export function shopAI(over: Partial<AIDefinition<unknown>> = {}): AIRegistry<unknown> {
  return defineAI({
    bot: 'shop',
    capabilities: [faq, problem, orders, secret, contact, openCart],
    permissions: ['orders:view'],
    can: async (permission, identity) => (grants.get(identity.sub ?? '') ?? []).includes(permission),
    facts: { orderCount: { type: 'number', condition: 'fact.orderCount', resolve: async () => 2 } },
    welcome: [
      { id: 'member', when: { fact: 'can:signed-in', op: 'truthy' }, text: 'welcome.member', actions: [{ name: 'orders' }, { name: 'secret' }] },
      { id: 'guest', text: 'welcome.guest', actions: [{ name: 'faq', title: 'welcome.askUs' }] },
    ],
    typing: { fact: 'can:signed-in', op: 'truthy' },
    scope: [{ name: 'faq' }, { name: 'problem' }, { name: 'openCart' }],
    jev: { model: 'jev-test' },
    ...over,
  });
}

const EN: Record<string, string> = {
  'welcome.member': 'Welcome back',
  'welcome.guest': 'Hello',
  'welcome.askUs': 'Ask us',
  'capability.router.gibberish': 'Say again?',
  'capability.router.offtopic': 'Not my topic',
  'capability.router.abuse': 'Stay courteous',
  'capability.router.blocked': 'Blocked',
  'capability.router.unavailable': 'Unavailable',
  'capability.personOnly.refused': 'A person only',
};
for (const name of ['faq', 'problem', 'orders', 'secret', 'contact', 'openCart', 'parcelLabel'])
  EN[`capability.${name}.title`] = `${name} title`;

/** The framework texts of the tests (English only). */
export const frameworkTexts = (language: string) => (language === 'en' ? EN : undefined);

/** Fresh in-memory stores; grants reset (signed-in callers hold `signed-in`). */
export function freshStores(settings?: BotSettings): MemoryAIStores {
  grants.clear();
  grants.set('u1', ['signed-in', 'orders:view']);
  grants.set('u2', ['signed-in']);
  return createMemoryAIStores({ now, settings });
}

/** A Jev answer picking `choice` with `confidence`. */
export function jevAnswer(choice: string, confidence = 0.9): JevCallResult {
  return {
    response: {
      model: 'jev-test',
      answers: { route: { type: 'choice', choice, confidence, probabilities: { [choice]: confidence } } },
      usage: { input_tokens: 10, output_tokens: 1 },
    },
    cost: { provider: 'typesafe', model: 'jev-test', inputTokens: 10, outputTokens: 1, usd: 0 },
  };
}

/** A fake Jev whose next answers are queued; records the requests. */
export function fakeJev(...answers: (JevCallResult | Error)[]) {
  const requests: JevRequest[] = [];
  const call = vi.fn(async (request: JevRequest) => {
    requests.push(request);
    const next = answers.shift();
    if (!next || next instanceof Error) throw next ?? new Error('no answer queued');
    return next;
  });
  return { jev: { call, apiKey: () => 'key', model: 'jev-test' }, requests };
}

/** Escalation counters of one caller, as the adapter's limiter keeps them. */
export function fakeCounters(): RouteCounters & { hits: Map<string, number> } {
  const hits = new Map<string, number>();
  const blockedOps = new Set<string>();
  return {
    hits,
    async blocked(operation) {
      return blockedOps.has(operation);
    },
    async count(operation, limit) {
      const n = (hits.get(operation) ?? 0) + 1;
      hits.set(operation, n);
      if (n > limit.maxAttempts) blockedOps.add(operation);
      return n <= limit.maxAttempts;
    },
  };
}
