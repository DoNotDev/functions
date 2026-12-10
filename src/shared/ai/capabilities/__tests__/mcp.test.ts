// packages/functions/src/shared/ai/capabilities/__tests__/mcp.test.ts
// The MCP wrapper as an OAuth 2.1 resource server: protected-resource metadata (no scopes); no
// token or one verifyToken rejects → 401 + WWW-Authenticate resource_metadata; an agent has
// exactly its user's can() (tools/list and tools/call, no 403); tools/list without browser
// capabilities nor when-false ones; the idempotency key from _meta; the agent logged as actor,
// none for the user's own token; rate limits; notifications.

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { handleMcp, MCP_PROTOCOL_VERSION } from '../mcp';
import type { AgentToken, McpOptions } from '../mcp';
import type { MemoryAIStores } from '../stores';
import { fakeJev, frameworkTexts, freshStores, shopAI } from './aiFixture';

const RESOURCE = 'https://x.supabase.co/functions/v1/ai/mcp';
const METADATA = `${RESOURCE}/.well-known/oauth-protected-resource`;

const tokens: Record<string, AgentToken> = {
  // u1 holds signed-in and orders:view, u2 signed-in only (aiFixture grants)
  full: { sub: 'u1', clientId: 'agent-1' },
  narrow: { sub: 'u2', clientId: 'agent-2' },
  own: { sub: 'u1', clientId: null },
};

let stores: MemoryAIStores;
let allow: ReturnType<typeof vi.fn<McpOptions<unknown>['allow']>>;

const options = (): McpOptions<unknown> => ({
  ai: shopAI(),
  resource: RESOURCE,
  authorizationServers: ['https://auth.example'],
  verifyToken: async (token) => tokens[token] ?? null,
  stores,
  frameworkTexts,
  jev: fakeJev().jev,
  platform: () => null,
  allow,
});

const rpc = (token: string | null, method: string, params?: Record<string, unknown>, id: number | null = 1) =>
  handleMcp(
    {
      method: 'POST',
      path: '',
      headers: new Headers(token ? { authorization: `Bearer ${token}` } : {}),
      body: { jsonrpc: '2.0', ...(id === null ? {} : { id }), method, ...(params ? { params } : {}) },
    },
    options()
  );

describe('handleMcp', () => {
  beforeEach(() => {
    stores = freshStores();
    allow = vi.fn(async () => true);
  });

  it('serves the protected-resource metadata (RFC 9728) without a token', async () => {
    const res = await handleMcp(
      { method: 'GET', path: '.well-known/oauth-protected-resource', headers: new Headers(), body: null },
      options()
    );
    expect(res).toMatchObject({
      status: 200,
      body: { resource: RESOURCE, authorization_servers: ['https://auth.example'], bearer_methods_supported: ['header'] },
    });
    expect(res.body).not.toHaveProperty('scopes_supported');
  });

  it('no token: 401 with resource_metadata; one verifyToken rejects: 401 invalid_token', async () => {
    const none = await rpc(null, 'initialize');
    expect(none.status).toBe(401);
    expect(none.headers?.['WWW-Authenticate']).toBe(`Bearer resource_metadata="${METADATA}"`);
    const forged = await rpc('forged', 'initialize');
    expect(forged.status).toBe(401);
    expect(forged.headers?.['WWW-Authenticate']).toBe(`Bearer error="invalid_token", resource_metadata="${METADATA}"`);
    expect(allow).not.toHaveBeenCalled();
  });

  it('initialize; notifications get 202; unknown methods -32601', async () => {
    expect((await rpc('full', 'initialize')).body).toMatchObject({
      result: { protocolVersion: MCP_PROTOCOL_VERSION, serverInfo: { name: 'shop' } },
    });
    expect(await rpc('full', 'notifications/initialized', undefined, null)).toEqual({ status: 202, body: null });
    expect((await rpc('full', 'resources/list')).body).toMatchObject({ error: { code: -32601 } });
  });

  it("tools/list: exactly what the agent's user may call now, no browser capability", async () => {
    const names = async (token: string) =>
      ((await rpc(token, 'tools/list')).body as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);
    expect(await names('full')).toEqual(['faq', 'problem', 'orders', 'contact']);
    expect(await names('narrow')).toEqual(['faq', 'orders', 'contact']);
  });

  it("tools/call: a capability the agent's user may not use is a plain tool error, never a 403", async () => {
    for (const [token, name] of [['narrow', 'problem'], ['full', 'secret']] as const) {
      const res = await rpc(token, 'tools/call', { name, arguments: { text: 'x' }, _meta: { idempotencyKey: 'k' } });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ result: { isError: true, content: [{ text: 'Not allowed' }] } });
    }
  });

  it('tools/call: key from _meta (missing on a writing tool: invalid params), agent logged as actor', async () => {
    expect((await rpc('full', 'tools/call', { name: 'problem', arguments: { text: 'x' } })).body).toMatchObject({
      error: { code: -32602 },
    });
    const res = await rpc('full', 'tools/call', { name: 'problem', arguments: { text: 'x' }, _meta: { idempotencyKey: 'k-1' } });
    expect(res.body).toMatchObject({
      result: {
        resultType: 'complete',
        structuredContent: { received: true },
        content: [{ type: 'text', text: '{"received":true}' }],
      },
    });
    expect(stores.log.at(-1)).toMatchObject({ capability: 'problem', sub: 'u1', actor: 'agent-1' });
    // the user's own token (no client): the user calls, no actor
    await rpc('own', 'tools/call', { name: 'problem', arguments: { text: 'y' }, _meta: { idempotencyKey: 'k-2' } });
    expect(stores.log.at(-1)).toMatchObject({ capability: 'problem', sub: 'u1', actor: null });
    expect((await rpc('full', 'tools/call', { name: 'openCart' })).body).toMatchObject({ error: { code: -32602 } });
  });

  it('rate limits: a tool call counts on its capability, the rest on ai-mcp; over the limit 429', async () => {
    await rpc('full', 'tools/call', { name: 'faq' });
    await rpc('full', 'tools/list');
    expect(allow.mock.calls.map((c) => c[1])).toEqual(['ai-faq', 'ai-mcp']);
    allow.mockResolvedValue(false);
    expect((await rpc('full', 'tools/call', { name: 'faq' })).status).toBe(429);
  });
});
