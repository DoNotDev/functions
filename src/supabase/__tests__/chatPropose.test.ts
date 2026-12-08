/**
 * @fileoverview Unit tests for `createChatProposeFunction`: creation checks, unknown source refused
 * by the body schema (400), a source refusal as 403 `{ error: code }`, a failed Jev call logged
 * (status, detail; never the key) then rethrown; guests by default (per-IP guest limit, the source
 * sees `userId` null), `guests: false` signed-in only. The base handler wrapper is stubbed.
 */

import * as v from 'valibot';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../baseFunction.js', () => ({
  createSupabaseHandler: vi.fn(
    (_operationName: string, schema: unknown, handler: unknown) => ({
      schema,
      handler,
    })
  ),
}));

import { CHAT_PROPOSE } from '@donotdev/core/server';
import type { AIAppConfig, ChatProposeSource } from '@donotdev/core/server';

import { ChatProposeRefusedError } from '../../shared/ai/chatPropose.js';
import { JevError } from '../../shared/ai/jev.js';
import { createSupabaseHandler } from '../baseFunction.js';
import { createChatProposeFunction } from '../ai/createChatProposeFunction.js';

const ai = { jev: { model: 'jev-test' } } as AIAppConfig;
const body = {
  source: 'products',
  texts: ['dry skin'],
  cut: 2,
  max: 3,
  language: 'fr',
};
const ctx = { uid: 'u1', userRole: 'user', guest: false, supabaseAdmin: {} };
const guestCtx = { uid: 'guest', userRole: 'guest', guest: true, supabaseAdmin: {} };

function create(source: Partial<ChatProposeSource>, call?: () => never) {
  const products: ChatProposeSource = {
    items: async () => [{ id: 'a', text: 'A', card: { id: 'a' } }],
    subject: 'Clients',
    question: 'Fit?',
    ...source,
  };
  return createChatProposeFunction({
    ai,
    sources: { products },
    ...(call ? { call } : {}),
  }) as unknown as {
    schema: v.GenericSchema;
    handler: (data: unknown, context: unknown) => Promise<unknown>;
  };
}

afterEach(() => {
  vi.mocked(createSupabaseHandler).mockClear();
  vi.restoreAllMocks();
  delete process.env.TYPESAFE_API_KEY;
});

describe('createChatProposeFunction', () => {
  it('fails loud at creation without a Jev model or without sources', () => {
    expect(() =>
      createChatProposeFunction({ ai: {} as AIAppConfig, sources: {} })
    ).toThrow(/Jev model/);
    expect(() => createChatProposeFunction({ ai, sources: {} })).toThrow(
      /no proposal source/
    );
  });

  it('refuses an unknown source in the body schema (400)', () => {
    const { schema } = create({});
    expect(v.safeParse(schema, body).success).toBe(true);
    const result = v.safeParse(schema, { ...body, source: 'brands' });
    expect(result.success).toBe(false);
    expect(result.issues?.[0]?.message).toBe('unknown proposal source');
  });

  it('answers a source refusal with 403 { error: code }', async () => {
    const { handler } = create({
      items: async () => {
        throw new ChatProposeRefusedError('not_pro');
      },
    });
    const response = (await handler(body, ctx)) as Response;
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'not_pro' });
  });

  it('logs a failed Jev call with status and detail, never the key, then fails', async () => {
    process.env.TYPESAFE_API_KEY = 'secret-key';
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { handler } = create({}, () => {
      throw new JevError('Jev HTTP 429: "slow down"', 429, 'slow down', 30);
    });
    await expect(handler(body, ctx)).rejects.toBeInstanceOf(JevError);
    expect(log).toHaveBeenCalledWith('[chatbot-propose] Jev call failed', {
      source: 'products',
      status: 429,
      detail: 'slow down',
      retryAfterSeconds: 30,
    });
    expect(JSON.stringify(log.mock.calls)).not.toContain('secret-key');
  });

  it('lets guests in by default, 5 a minute per IP; guests: false = signed-in only', () => {
    create({});
    const open = vi.mocked(createSupabaseHandler).mock.calls[0] as unknown[];
    expect(open[3]).toBe('guest');
    expect(open[5]).toEqual({
      guests: { rateLimit: CHAT_PROPOSE.GUEST_RATE_LIMIT },
    });
    expect(CHAT_PROPOSE.GUEST_RATE_LIMIT.maxAttempts).toBe(5);
    vi.mocked(createSupabaseHandler).mockClear();
    createChatProposeFunction({
      ai,
      sources: { products: { items: async () => [], subject: 'S', question: 'Q' } },
      guests: false,
    });
    const closed = vi.mocked(createSupabaseHandler).mock.calls[0] as unknown[];
    expect(closed[3]).toBe('user');
    expect(closed[5]).toBeUndefined();
  });

  it('passes a guest to the source as userId null, a signed-in caller by id', async () => {
    const seen: unknown[] = [];
    const { handler } = create({
      items: async (sourceCtx) => {
        seen.push(sourceCtx.userId);
        return [];
      },
    });
    await handler(body, guestCtx);
    await handler(body, ctx);
    expect(seen).toEqual([null, 'u1']);
  });
});
