/**
 * @fileoverview Unit tests for `createAIAdminFunction`, the Supabase adapter of the bot's admin
 * function: one `createSupabaseHandler` per operation, each with the `admin` role (the session's
 * CRUD role, checked before anything runs) and its own counter `ai-admin-<operation>`;
 * `reportReply` only when the app gives its report mail; `POST ai-admin/<operation>` reaches its
 * handler, an unknown path is 404, another method 405, OPTIONS the CORS preflight. The base
 * handler is stubbed (what runs behind it: `shared/ai/admin/__tests__`).
 */

import { describe, expect, it, vi } from 'vitest';

const handlers = vi.hoisted(() => new Map<string, { role: unknown; seen: Request[] }>());

vi.mock('../baseFunction.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../baseFunction.js')>()),
  createSupabaseHandler: vi.fn((name: string, _schema: unknown, _handler: unknown, role: unknown) => {
    const entry = { role, seen: [] as Request[] };
    handlers.set(name, entry);
    return async (req: Request) => {
      entry.seen.push(req);
      return new Response(JSON.stringify({ handled: name }), { status: 200 });
    };
  }),
}));

// Import after the mock so the adapter picks it up.
import { AI_ADMIN_OPERATIONS } from '@donotdev/core/server';

import { defineAI } from '../../shared/ai/capabilities/define.js';
import type { SupabaseHandlerContext } from '../baseFunction.js';
import { createAIAdminFunction } from '../ai/createAIAdminFunction.js';

const ai = defineAI<SupabaseHandlerContext>({
  bot: 'shop',
  capabilities: [],
  can: async () => false,
  welcome: [{ id: 'all', text: 'capability.welcome.default' }],
  jev: { model: 'jev-test' },
});

const mail = {
  email: { send: vi.fn() } as never,
  addresses: async () => ({ from: 'team@shop.test', to: 'team@shop.test' }),
};

const at = (path: string, method = 'POST') =>
  new Request(`https://x.supabase.co/functions/v1/${path}`, { method });

describe('createAIAdminFunction', () => {
  it('one admin-role handler per operation, its own counter; reportReply only with the report mail, faqSync only with the sitemap', () => {
    handlers.clear();
    createAIAdminFunction({ ai });
    expect([...handlers.keys()]).toEqual(
      AI_ADMIN_OPERATIONS.filter((name) => name !== 'reportReply' && name !== 'faqSync').map(
        (name) => `ai-admin-${name}`
      )
    );
    for (const { role } of handlers.values()) expect(role).toBe('admin');
    handlers.clear();
    createAIAdminFunction({ ai, reportReply: { mail }, faqSync: { sitemap: 'https://shop.test/sitemap.xml' } });
    expect([...handlers.keys()]).toEqual(AI_ADMIN_OPERATIONS.map((name) => `ai-admin-${name}`));
  });

  it('POST ai-admin/<operation> reaches its handler; unknown 404, another method 405, OPTIONS preflight', async () => {
    handlers.clear();
    const serve = createAIAdminFunction({ ai });
    const ok = await serve(at('ai-admin/stats'));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ handled: 'ai-admin-stats' });
    expect(handlers.get('ai-admin-stats')!.seen).toHaveLength(1);

    expect((await serve(at('ai-admin/nope'))).status).toBe(404);
    expect((await serve(at('ai-admin'))).status).toBe(404);
    // not configured: no such path
    expect((await serve(at('ai-admin/reportReply'))).status).toBe(404);
    // the ai function's paths are not the admin function's
    expect((await serve(at('ai/stats'))).status).toBe(404);

    const get = await serve(at('ai-admin/stats', 'GET'));
    expect(get.status).toBe(405);
    expect(get.headers.get('Allow')).toBe('POST');
    expect(handlers.get('ai-admin-stats')!.seen).toHaveLength(1);

    const preflight = await serve(at('ai-admin/stats', 'OPTIONS'));
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('Access-Control-Allow-Methods')).toBe('POST, OPTIONS');
  });
});
