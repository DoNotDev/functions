/**
 * @fileoverview Unit tests of the caller's database client on `ai/mcp` (`createAIFunction`): a
 * tool call's handler context carries the agent's user (`callerById`: read now) as `principal`
 * and `supabaseCaller`, a client acting as that user (`asCaller`), so a capability runs with its
 * user's rights on the MCP channel as on the `http` one. Supabase, the rate limiter, the user
 * read and the Postgres stores are stubbed (the MCP core: `shared/ai/capabilities/__tests__`).
 */

import * as v from 'valibot';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const createClient = vi.hoisted(() =>
  vi.fn((url: string, key: string, options?: unknown) => ({ url, key, options }))
);

vi.mock('@supabase/supabase-js', () => ({ createClient }));

vi.mock('../baseFunction.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../baseFunction.js')>()),
  rateLimitCaller: vi.fn(async () => null),
}));
vi.mock('../serviceClient.js', () => ({ createAdminClient: vi.fn(() => ({ admin: true })) }));
vi.mock('../auth/databaseRole.js', async () => {
  const { sessionOfClaims } = await import('../caller.js');
  return { callerById: vi.fn(async (uid: string) => sessionOfClaims({ sub: uid, app_metadata: { role: 'admin' } })) };
});
vi.mock('../caller.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../caller.js')>()),
  asCaller: vi.fn((session: unknown) => ({ actingAs: session })),
}));

vi.mock('../utils/rateLimiter.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/rateLimiter.js')>()),
  checkRateLimitWithPostgres: vi.fn(async () => ({ allowed: true })),
}));

vi.mock('../ai/postgresStores.js', async () => {
  const { freshStores } = await import('../../shared/ai/capabilities/__tests__/aiFixture.js');
  return { createPostgresAIStores: vi.fn(() => freshStores()) };
});

// Import after the mocks so the adapter picks them up.
import { defineAI, defineCapability } from '../../shared/ai/capabilities/define.js';
import type { SupabaseHandlerContext } from '../baseFunction.js';
import { createAIFunction } from '../ai/createAIFunction.js';

const ENV = {
  SUPABASE_URL: 'https://x.supabase.co',
  SUPABASE_ANON_KEY: 'anon-key',
};

/** What the capability saw of its caller's client. */
let seen: unknown;

const empty = v.object({});

const whoAmI = defineCapability<typeof empty, typeof empty, SupabaseHandlerContext>({
  name: 'whoAmI',
  description: 'Reads with the caller rights',
  inputSchema: empty,
  outputSchema: empty,
  annotations: { readOnlyHint: true },
  handler: async (_input, ctx) => {
    seen = { client: ctx.platform.supabaseCaller(), principal: ctx.platform.principal };
    return { resultType: 'complete', structuredContent: {} };
  },
});

const ai = defineAI<SupabaseHandlerContext>({
  bot: 'shop',
  capabilities: [whoAmI],
  can: async () => false,
  welcome: [{ id: 'all', text: 'capability.welcome.default' }],
  jev: { model: 'jev-test' },
});

const call = (token: string) =>
  new Request('https://x.supabase.co/functions/v1/ai/mcp', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'whoAmI', arguments: {} },
    }),
  });

describe('ai/mcp: the caller database client', () => {
  beforeEach(() => {
    Object.assign(process.env, ENV);
    seen = undefined;
    createClient.mockClear();
  });
  afterEach(() => {
    for (const key of Object.keys(ENV)) delete process.env[key];
  });

  it("an agent's tool call acts as its user, read now (role, tier), its client kept", async () => {
    const serve = createAIFunction({
      ai,
      mcp: {
        resource: 'https://shop.test/mcp',
        verifyToken: async (token) => (token === 'agent-token' ? { sub: 'u1', clientId: 'agent-1' } : null),
      },
    });
    const res = await serve(call('agent-token'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { result?: { isError?: boolean } };
    expect(body.result?.isError).toBeFalsy();
    const principal = { uid: 'u1', role: 'admin', tier: 'free', memberships: [] };
    expect(seen).toEqual({
      // the minted token keeps the agent's OAuth client (client_id)
      client: { actingAs: { caller: principal, appMetadata: { role: 'admin' }, clientId: 'agent-1' } },
      principal,
    });
  });

  it('a token verifyToken refuses never reaches a handler', async () => {
    const serve = createAIFunction({
      ai,
      mcp: { resource: 'https://shop.test/mcp', verifyToken: async () => null },
    });
    expect((await serve(call('forged'))).status).toBe(401);
    expect(seen).toBeUndefined();
  });
});
