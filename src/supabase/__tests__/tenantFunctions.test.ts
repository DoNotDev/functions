/**
 * @fileoverview Unit tests of one `ai` / `ai-admin` function serving a bot per tenant
 * (`createTenantAIFunction`, `createTenantAIAdminFunction`): the tenant of the path picks the
 * capabilities, an unknown or malformed one is 404 before anything runs, a visitor's site key
 * opens its own tenant only, the admin function admits the app's admins and the tenant's members
 * and nobody else. The session check, the database client and the Postgres stores are stubbed.
 */

import * as v from 'valibot';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  verify: vi.fn(),
  /** The caller's `dndev_memberships` rows. */
  memberships: [] as { tenant_id: string; role: string }[],
  /** The bot of every store opened. */
  stores: [] as string[],
}));

vi.mock('@supabase/supabase-js', () => ({
  createClient: vi.fn(() => ({
    rpc: vi.fn(async () => ({ data: { allowed: true, remaining: 1, reset_at: null, block_remaining_seconds: null }, error: null })),
    from: () => ({ select: () => ({ eq: async () => ({ data: db.memberships, error: null }) }) }),
  })),
}));
vi.mock('../caller.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../caller.js')>()),
  verifyAccessToken: (token: string) => db.verify(token),
}));
vi.mock('../utils/rateLimiter.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/rateLimiter.js')>()),
  checkRateLimitWithPostgres: vi.fn(async () => ({ allowed: true })),
}));
vi.mock('../ai/postgresStores.js', async () => {
  const { freshStores } = await import('../../shared/ai/capabilities/__tests__/aiFixture.js');
  return {
    createPostgresAIStores: vi.fn((_admin: unknown, bot: string) => {
      db.stores.push(bot);
      return freshStores();
    }),
  };
});

import { defineAI, defineCapability } from '../../shared/ai/capabilities/define.js';
import type { SupabaseHandlerContext } from '../baseFunction.js';
import { sessionOfClaims } from '../caller.js';
import { createTenantAIAdminFunction, createTenantAIFunction } from '../ai/tenantFunctions.js';

const ENV = {
  SUPABASE_URL: 'https://x.supabase.co',
  SUPABASE_ANON_KEY: 'anon-key',
  SUPABASE_SECRET_KEY: 'secret',
};

const empty = v.object({});

/** One tenant's options: a guest capability answering with the bot's name. */
function tenantOptions(bot: string) {
  const output = v.object({ bot: v.string(), visitorOf: v.nullable(v.string()) });
  const whoAmI = defineCapability<typeof empty, typeof output, SupabaseHandlerContext>({
    name: 'whoAmI',
    description: 'Names the bot',
    inputSchema: empty,
    outputSchema: output,
    annotations: { readOnlyHint: true },
    handler: async (_input, ctx) => ({
      resultType: 'complete',
      structuredContent: { bot, visitorOf: ctx.platform.principal.visitor?.tenantId ?? null },
    }),
  });
  return {
    ai: defineAI<SupabaseHandlerContext>({
      bot,
      name: `The ${bot} shop`,
      capabilities: [whoAmI],
      messages: { en: { 'capability.whoAmI.title': 'Who am I', 'capability.whoAmI.output.bot.title': 'Bot', 'capability.whoAmI.output.visitorOf.title': 'Visitor of' } },
      can: async () => false,
      welcome: [{ id: 'all', text: 'capability.welcome.default' }],
      jev: { model: 'jev-test' },
    }),
    mcp: { resource: `https://${bot}.example/mcp`, guests: true },
    visitors: {
      rateLimit: { maxAttempts: 10, windowMs: 60_000, blockDurationMs: 60_000 },
      resolveSiteKey: async (key: string) => ({ 'key-a': 'tenant-a', 'key-b': 'tenant-b' })[key] ?? null,
    },
  };
}

const tenants = new Map([
  ['tenant-a', tenantOptions('tenant-a')],
  ['tenant-b', tenantOptions('tenant-b')],
]);
const resolve = vi.fn((tenantId: string) => tenants.get(tenantId) ?? null);

const at = (path: string, init: RequestInit = {}) => new Request(`https://x.supabase.co/functions/v1/${path}`, init);
const post = (path: string, headers: Record<string, string> = {}) =>
  at(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ language: 'en', contextId: null }),
  });

/** A user token: the session `verifyAccessToken` answers is the test's. */
const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const bearer = { authorization: `Bearer ${part({ alg: 'HS256' })}.${part({ sub: 'u1', role: 'authenticated' })}.sig` };

beforeEach(() => {
  Object.assign(process.env, ENV);
  db.memberships = [];
  db.stores = [];
  resolve.mockClear();
  db.verify.mockReset();
});
afterEach(() => {
  for (const key of Object.keys(ENV)) delete process.env[key];
});

describe('createTenantAIFunction', () => {
  const serve = createTenantAIFunction(resolve);

  it("serves the tenant's own capabilities, under its own paths and name", async () => {
    for (const bot of ['tenant-a', 'tenant-b']) {
      const response = await serve(at(`ai/${bot}/openapi.json`));
      expect(response.status).toBe(200);
      const doc = (await response.json()) as { info: { title: string }; paths: Record<string, unknown> };
      expect(doc.info.title).toContain(`The ${bot} shop`);
      expect(Object.keys(doc.paths).length).toBeGreaterThan(0);
      for (const path of Object.keys(doc.paths)) expect(path.startsWith(`/ai/${bot}/`), path).toBe(true);
    }
    expect(new Set(db.stores)).toEqual(new Set(['tenant-a', 'tenant-b']));
  });

  it("a tenant's API at its own address: the OpenAPI document names it, never the function's", async () => {
    const own = { ...tenantOptions('tenant-a'), api: { server: 'https://tenant-a.example/api' } };
    const response = await createTenantAIFunction((id) => (id === 'tenant-a' ? own : null))(at('ai/tenant-a/openapi.json'));
    const doc = (await response.json()) as { servers: { url: string }[]; paths: Record<string, unknown> };
    expect(doc.servers).toEqual([{ url: 'https://tenant-a.example/api' }]);
    expect(Object.keys(doc.paths)).toEqual(['/whoAmI']);
    expect(JSON.stringify(doc)).not.toContain('supabase');
  });

  it('an unknown, missing or malformed tenant is 404, and nothing runs', async () => {
    for (const path of ['ai/tenant-c/openapi.json', 'ai/openapi.json', 'ai', 'ai/', 'ai/tenant%2Da/openapi.json', `ai/${'a'.repeat(65)}/x`])
      expect((await serve(at(path))).status, path).toBe(404);
    expect(db.stores).toEqual([]);
    expect(resolve.mock.calls.flat()).toEqual(['tenant-c', 'openapi.json'].filter((id) => /^[\w-]+$/.test(id)));
  });

  it("refuses to serve a tenant with another bot's capabilities", async () => {
    const crossed = createTenantAIFunction(() => tenants.get('tenant-b')!);
    await expect(crossed(at('ai/tenant-a/openapi.json'))).rejects.toThrow('Tenant "tenant-a" got the AI of bot "tenant-b"');
  });

  it('a site key opens its own tenant only', async () => {
    const own = await serve(post('ai/tenant-a/list', { 'x-dndev-site-key': 'key-a' }));
    expect(own.status).toBe(200);
    expect(JSON.stringify(await own.json())).toContain('whoAmI');
    const crossed = await serve(post('ai/tenant-a/list', { 'x-dndev-site-key': 'key-b' }));
    const unknown = await serve(post('ai/tenant-a/list', { 'x-dndev-site-key': 'nope' }));
    expect(crossed.status).toBeGreaterThanOrEqual(400);
    expect(crossed.status).toBe(unknown.status);
    expect(await crossed.json()).toEqual(await unknown.json());
  });

  it("a tenant's public MCP server: an agent without a token calls as a visitor of that tenant", async () => {
    const response = await serve(
      at('ai/tenant-a/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whoAmI', arguments: {} } }),
      })
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ result: { structuredContent: { bot: 'tenant-a', visitorOf: 'tenant-a' } } });
  });

  it('OPTIONS is the CORS preflight', async () => {
    const preflight = await serve(at('ai/tenant-a/whoAmI', { method: 'OPTIONS' }));
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('Access-Control-Allow-Methods')).toBe('GET, POST, OPTIONS');
  });
});

describe('createTenantAIAdminFunction', () => {
  const serve = createTenantAIAdminFunction(resolve);
  const signedInAs = (role: string) => db.verify.mockResolvedValue(sessionOfClaims({ sub: 'u1', app_metadata: { role } }));
  const run = (tenant: string, operation: string, args: object, headers: Record<string, string> = bearer) =>
    serve(
      at(`ai-admin/${tenant}/${operation}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ language: 'en', arguments: args }),
      })
    );
  const capabilities = (tenant: string, headers?: Record<string, string>) =>
    run(tenant, 'botCapabilities', { days: 1 }, headers);

  it("a member's role in the tenant: `user` reviews the bot, `admin` also changes its words", async () => {
    signedInAs('user');
    for (const [role, words] of [
      ['user', 403],
      ['admin', 200],
    ] as const) {
      db.memberships = [{ tenant_id: 'tenant-a', role }];
      const reviewed = await capabilities('tenant-a');
      expect(reviewed.status, role).toBe(200);
      expect((await run('tenant-a', 'botScript', {})).status, role).toBe(words);
      expect((await run('tenant-a', 'botTexts', {})).status, role).toBe(words);
      expect((await run('tenant-a', 'botSettingsPublish', { note: 'x' })).status, role).toBe(403);
    }
  });

  it("a tenant's `admin` saves and publishes its words; a `user` does neither", async () => {
    signedInAs('user');
    for (const [role, status] of [
      ['user', 403],
      ['admin', 200],
    ] as const) {
      db.memberships = [{ tenant_id: 'tenant-a', role }];
      const keyed = () => ({ ...bearer, 'idempotency-key': crypto.randomUUID() });
      expect((await run('tenant-a', 'botTextsSave', { textEdits: [] }, keyed())).status, role).toBe(status);
      expect((await run('tenant-a', 'botTextsPublish', { note: 'x' }, keyed())).status, role).toBe(status);
      expect((await run('tenant-a', 'botSettingsPublish', { note: 'x' }, keyed())).status, role).toBe(403);
    }
  });

  it('the role `admin` in one tenant gives nothing in another', async () => {
    signedInAs('user');
    db.memberships = [
      { tenant_id: 'tenant-a', role: 'admin' },
      { tenant_id: 'tenant-b', role: 'user' },
    ];
    expect((await run('tenant-b', 'botScript', {})).status).toBe(403);
  });

  it("a tenant's member opens its own bot, never another's", async () => {
    signedInAs('user');
    db.memberships = [{ tenant_id: 'tenant-a', role: 'user' }];
    expect((await capabilities('tenant-a')).status).toBe(200);
    db.stores = [];
    expect((await capabilities('tenant-b')).status).toBe(403);
    expect(db.stores).toEqual([]);
  });

  it('a signed-in user of no tenant is refused; without a session too', async () => {
    signedInAs('user');
    expect((await capabilities('tenant-a')).status).toBe(403);
    expect((await capabilities('tenant-a', {})).status).toBe(401);
    expect(db.stores).toEqual([]);
  });

  it("an admin of the app manages every tenant's bot", async () => {
    signedInAs('admin');
    for (const tenant of ['tenant-a', 'tenant-b']) {
      expect((await capabilities(tenant)).status).toBe(200);
      expect((await run(tenant, 'botScript', {})).status).toBe(200);
    }
  });

  it("only the super role sets a tenant's bot up: its member and the app's admin are refused", async () => {
    db.memberships = [{ tenant_id: 'tenant-a', role: 'admin' }];
    for (const role of ['user', 'admin']) {
      signedInAs(role);
      expect((await run('tenant-a', 'botSettingsPublish', { note: 'x' })).status, role).toBe(403);
    }
    expect(db.stores).toEqual([]);
    signedInAs('super');
    const keyed = { ...bearer, 'idempotency-key': crypto.randomUUID() };
    expect((await run('tenant-a', 'botSettingsPublish', { note: 'x' }, keyed)).status).toBe(200);
  });

  it('an unknown tenant is 404, as a path without one', async () => {
    signedInAs('admin');
    expect((await capabilities('tenant-c')).status).toBe(404);
    expect((await serve(post('ai-admin/stats', bearer))).status).toBe(404);
  });
});
