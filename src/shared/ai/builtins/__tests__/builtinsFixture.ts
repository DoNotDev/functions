// packages/functions/src/shared/ai/builtins/__tests__/builtinsFixture.ts
// Shared harness of the built-in and admin-function tests: an AI of built-ins over in-memory
// stores, the app's can() over a grant list, the framework's real English texts (a key a built-in
// uses and the locale lacks throws), a queued fake Jev, a fake e-mail provider, a clock, one call
// helper that goes through runCapability (the single door of the capabilities) and one through
// runAIAdmin (the admin function's, its admin role checked by the adapter before).

import { vi } from 'vitest';

import aiEn from '@donotdev/core/locales/lazy/ai_en.json' with { type: 'json' };
import type { CallerIdentity, JevAnswer, JevRequest } from '@donotdev/core/server';

import type { EmailProviderAdapter } from '../../../email/provider';
import type { JevCallResult } from '../../jev';
import { aiAdminOperations } from '../../admin/operations';
import type { AIAdminOptions } from '../../admin/operations';
import { runAIAdmin } from '../../admin/run';
import { defineAI } from '../../capabilities/define';
import type { AIChannel, AIDefinition, Capability } from '../../capabilities/define';
import { runCapability } from '../../capabilities/run';
import { createMemoryAIStores } from '../../capabilities/stores';
import type { BotSettings, MemoryAIStores } from '../../capabilities/stores';
import { flattenMessages } from '../../capabilities/translate';

export const guest: CallerIdentity = { sub: null };
export const user: CallerIdentity = { sub: 'u1' };
export const other: CallerIdentity = { sub: 'u2' };
export const staff: CallerIdentity = { sub: 'a1' };

/** What the app's can() grants per sub (the framework only reads the answers). */
const GRANTS: Record<string, string[]> = {
  u1: ['signed-in'],
  u2: ['signed-in'],
  a1: ['signed-in', 'admin'],
};

export const clock = { at: Date.parse('2026-12-09T10:00:00Z') };
export const now = () => new Date(clock.at);

const EN = flattenMessages((aiEn as { capability: unknown }).capability, 'capability');
/** The framework texts the harness serves (English only). */
export const frameworkTexts = (language: string) => (language === 'en' ? EN : undefined);

export const t = (key: string) => {
  const text = EN[key];
  if (text === undefined) throw new Error(`missing ${key}`);
  return text;
};

/** The app's admins, as its `when`. */
export const ADMIN = { fact: 'can:admin', op: 'truthy' } as const;

/** An editor's faq entry as the admin's CRUD writes it into `ai_faq_entries`: live, no source, no hash. */
export const editorEntry = (row: {
  language: string;
  key: string;
  question: string;
  answer: string;
  permission?: string | null;
  actions?: { name: string; arguments?: Record<string, unknown> }[];
}) => ({
  ...row,
  permission: row.permission ?? null,
  actions: row.actions ?? [],
  source: null,
  hash: '',
  feeder: 'editor' as const,
  status: 'available' as const,
});

/** A Jev result answering `question` with `answer`. */
export function jevResult(answers: Record<string, JevAnswer>): JevCallResult {
  return {
    response: { model: 'jev-test', answers, usage: { input_tokens: 10, output_tokens: 1 } },
    cost: { provider: 'typesafe', model: 'jev-test', inputTokens: 10, outputTokens: 1, usd: 0 },
  };
}

export const choice = (pick: string, confidence = 0.9): JevAnswer => ({
  type: 'choice',
  choice: pick,
  confidence,
  probabilities: { [pick]: confidence },
});
export const noul = (value: number): JevAnswer => ({ type: 'noul', noul: value });
export const score = (value: number): JevAnswer => ({
  type: 'score',
  score: value,
  confidence: 0.9,
  legend: {},
  probabilities: {},
});

/** A fake e-mail provider recording what it sends. */
export function fakeMail() {
  const sent: Parameters<EmailProviderAdapter['send']>[0][] = [];
  const email: EmailProviderAdapter = {
    send: vi.fn(async (params) => {
      sent.push(params);
      return { messageId: `m${sent.length}` };
    }),
  };
  return { email, sent, mail: { email, addresses: { from: 'bot@shop.test', to: 'team@shop.test' } } };
}

/** An AI of `capabilities`, its admin function (`adminOptions`), and what the tests drive them with. */
export function harness(
  capabilities: readonly Capability[],
  over: Partial<AIDefinition<unknown>> = {},
  settings?: BotSettings,
  adminOptions: AIAdminOptions<unknown> = {}
) {
  clock.at = Date.parse('2026-12-09T10:00:00Z');
  const ai = defineAI<unknown>({
    bot: 'shop',
    capabilities,
    can: async (permission, identity) => (GRANTS[identity.sub ?? ''] ?? []).includes(permission),
    welcome: [{ id: 'all', text: 'capability.welcome.default' }],
    jev: { model: 'jev-test' },
    formats: { orderNumber: { pattern: '^KB-\\d{3}$' } },
    ...over,
  });
  const stores: MemoryAIStores = createMemoryAIStores({ now, settings });
  const queue: JevCallResult[] = [];
  const requests: JevRequest[] = [];
  const jev = {
    call: vi.fn(async (request: JevRequest) => {
      requests.push(request);
      const next = queue.shift();
      if (!next) throw new Error('no Jev answer queued');
      return next;
    }),
    apiKey: () => 'key',
    model: 'jev-test',
  };
  /** The typed-text budget: true until a test sets `budget.left` to 0. */
  const budget = { left: Infinity };
  const spend = vi.fn(async (_operation: string, _limits: unknown) => {
    budget.left -= 1;
    return budget.left >= 0;
  });
  let keys = 0;
  const run = (
    identity: CallerIdentity,
    contextId: string,
    name: string,
    args: Record<string, unknown> = {},
    o: {
      key?: string | null;
      history?: { role: 'user' | 'assistant'; text: string }[];
      /** The entry the call comes through (default `http`, the chat's). */
      channel?: AIChannel;
      /** The admin's test mode (`AITestMode`). */
      test?: { persona?: string; draft: boolean };
    } = {}
  ) =>
    runCapability(
      ai,
      {
        name,
        body: {
          contextId,
          language: 'en',
          arguments: args,
          ...(o.history ? { history: o.history } : {}),
          ...(o.test ? { test: o.test } : {}),
        },
        idempotencyKey: o.key === undefined ? `k-${(keys += 1)}` : o.key,
        identity,
        channel: o.channel ?? 'http',
      },
      { stores, platform: null, frameworkTexts, jev, spend, now }
    );
  const operations = aiAdminOperations<unknown>(adminOptions);
  /** An operation of the admin function, as the adapter calls it once the admin role passed. */
  const admin = (
    identity: CallerIdentity,
    name: string,
    args: Record<string, unknown> = {},
    o: {
      key?: string | null;
      /** The raw request body, in place of `{ language: 'en', arguments: args }` (a malformed one). */
      body?: unknown;
    } = {}
  ) =>
    runAIAdmin(
      ai,
      operations,
      {
        name,
        body: o.body === undefined ? { language: 'en', arguments: args } : o.body,
        idempotencyKey: o.key === undefined ? `k-${(keys += 1)}` : o.key,
        identity,
        channel: 'http',
      },
      { stores, platform: null, frameworkTexts, jev, spend, now }
    );
  return {
    ai,
    stores,
    jev,
    spend,
    budget,
    requests,
    /** Queues Jev's next answers. */
    answer: (...results: JevCallResult[]) => queue.push(...results),
    open: (identity: CallerIdentity) => stores.contexts.open(identity, null),
    run,
    admin,
  };
}
