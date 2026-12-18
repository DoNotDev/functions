// packages/functions/src/shared/ai/capabilities/__tests__/mcp.test.ts
// The MCP wrapper as an OAuth 2.1 resource server: protected-resource metadata (no scopes); no
// token or one verifyToken rejects → 401 + WWW-Authenticate resource_metadata; an agent has
// exactly its user's can() (tools/list and tools/call, no 403); tools/list without browser
// capabilities nor when-false ones nor those not offered on mcp (`offeredOn`: an unknown tool on
// tools/call); the idempotency key from _meta; the agent logged as actor, none for the user's own token; rate
// limits; notifications; every call runs on the mcp channel and never in test mode; the
// platform (the agent's user and role) is built per call. A capability kept out of the chat is a
// tool: listed when its when holds, a missing field a tool error (never input_required), a
// manual approval a task the agent cannot settle. server/discover (2026-07-28) and the revision named in _meta (-32022).
// File arguments (io.modelcontextprotocol/files): the extension is declared; a call with files from
// a client that does not declare it is -32021 (HTTP 400, the capability in data); with it the first
// call is upload_required and the same call with params.requestState, once the bytes are put, runs.

import * as v from 'valibot';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AI_FILES_EXTENSION } from '@donotdev/core/server';

import { defineCapability } from '../define';
import type { AIRegistry } from '../define';
import { aiFile } from '../files';
import { handleMcp } from '../mcp';
import type { AgentToken, McpOptions } from '../mcp';
import type { MemoryAIStores } from '../stores';
import {
  contact,
  fakeJev,
  faq,
  frameworkTexts,
  freshStores,
  openCart,
  orders,
  parcelLabel,
  problem,
  secret,
  shopAI,
} from './aiFixture';

const RESOURCE = 'https://x.supabase.co/functions/v1/ai/mcp';
const METADATA = `${RESOURCE}/.well-known/oauth-protected-resource`;

const tokens: Record<string, AgentToken> = {
  // u1 holds signed-in and orders:view, u2 signed-in only (aiFixture grants)
  full: { sub: 'u1', clientId: 'agent-1' },
  narrow: { sub: 'u2', clientId: 'agent-2' },
  own: { sub: 'u1', clientId: null },
};

let stores: MemoryAIStores;
let ai: AIRegistry<unknown> | undefined;
let allow: ReturnType<typeof vi.fn<McpOptions<unknown>['allow']>>;

const options = (): McpOptions<unknown> => ({
  ai: ai ?? shopAI(),
  resource: RESOURCE,
  authorizationServers: ['https://auth.example'],
  verifyToken: async (token) => tokens[token] ?? null,
  stores,
  frameworkTexts,
  jev: fakeJev().jev,
  platform: () => null,
  allow,
});

const rpc = (token: string | null, method: string, params?: Record<string, unknown>, id: number | null = 1, guests = false) =>
  handleMcp(
    {
      method: 'POST',
      path: '',
      headers: new Headers(token ? { authorization: `Bearer ${token}` } : {}),
      body: { jsonrpc: '2.0', ...(id === null ? {} : { id }), method, ...(params ? { params } : {}) },
    },
    { ...options(), guests }
  );

describe('handleMcp', () => {
  beforeEach(() => {
    stores = freshStores();
    allow = vi.fn(async () => true);
    ai = undefined;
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

  it("open to guests: no token is a guest with a guest's tools, a refused token still a 401", async () => {
    const names = async (token: string | null) =>
      ((await rpc(token, 'tools/list', undefined, 1, true)).body as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);
    const guest = await names(null);
    const member = await names('full');
    expect(guest.length).toBeGreaterThan(0);
    expect(guest.length).toBeLessThan(member.length);
    for (const name of guest) expect(member).toContain(name);
    // what only a member sees is refused to a guest who names it
    expect(guest).not.toContain('problem');
    const refused = await rpc(null, 'tools/call', { name: 'problem', arguments: { text: 'x' }, _meta: { idempotencyKey: 'k' } }, 1, true);
    expect(refused.body).toMatchObject({ result: { isError: true, content: [{ text: 'Not allowed' }] } });
    expect(allow).toHaveBeenCalledWith(null, 'ai-mcp', expect.anything());
    expect((await rpc('forged', 'tools/list', undefined, 1, true)).status).toBe(401);
  });

  it('initialize; notifications get 202; unknown methods -32601', async () => {
    expect((await rpc('full', 'initialize')).body).toMatchObject({
      result: {
        protocolVersion: '2025-11-25',
        serverInfo: { name: 'shop' },
        // file arguments are uploaded first (the MCP files extension)
        capabilities: { tools: { listChanged: false }, extensions: { [AI_FILES_EXTENSION]: { upload: {} } } },
      },
    });
    expect(await rpc('full', 'notifications/initialized', undefined, null)).toEqual({ status: 202, body: null });
    expect((await rpc('full', 'resources/list')).body).toMatchObject({ error: { code: -32601 } });
  });

  it('server/discover (2026-07-28): versions, capabilities, identity in _meta, cacheable', async () => {
    const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' };
    const res = await rpc('full', 'server/discover', { _meta: meta });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: {
        resultType: 'complete',
        supportedVersions: ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26'],
        capabilities: { tools: { listChanged: false }, extensions: { [AI_FILES_EXTENSION]: { upload: {} } } },
        ttlMs: 3_600_000,
        cacheScope: 'public',
        _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'shop', version: '1' } },
      },
    });
    // no persona has an access text: no instructions
    expect(res.body).not.toHaveProperty('result.instructions');
    expect(allow).toHaveBeenCalledWith(tokens.full, 'ai-mcp', expect.anything());
    // a 2026-07-28 request without a handshake: tools/list answers, with its resultType
    expect((await rpc('full', 'tools/list', { _meta: meta })).body).toMatchObject({ result: { resultType: 'complete' } });
  });

  it('instructions (discover and initialize): one line per signed-in non-admin persona with an access text, same for every caller', async () => {
    const person = (id: string, admin: boolean, access?: string) => ({
      id,
      label: `persona.${id}`,
      facts: { 'can:signed-in': true, 'can:admin': admin, 'can:orders:view': false },
      ...(access ? { access: `persona.${id}.access` } : {}),
    });
    ai = shopAI({
      personas: [person('member', false), person('buyer', false, 'x'), person('admin', true, 'x')],
      messages: {
        en: {
          'persona.member': 'Member',
          'persona.buyer': 'Buyer',
          'persona.buyer.access': 'Ask for buyer access in My account',
          'persona.admin': 'Admin',
          'persona.admin.access': 'Secret',
        },
      },
    });
    const expected = 'Buyer: Ask for buyer access in My account';
    const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' };
    expect((await rpc('full', 'server/discover', { _meta: meta })).body).toMatchObject({
      result: { instructions: expected, cacheScope: 'public' },
    });
    expect((await rpc('narrow', 'server/discover', { _meta: meta })).body).toMatchObject({ result: { instructions: expected } });
    expect((await rpc('full', 'initialize')).body).toMatchObject({ result: { instructions: expected } });
  });

  it('a revision named in _meta that the server does not speak: -32022, HTTP 400, the supported ones', async () => {
    const res = await rpc('full', 'tools/list', { _meta: { 'io.modelcontextprotocol/protocolVersion': '1900-01-01' } });
    expect(res).toEqual({
      status: 400,
      body: {
        jsonrpc: '2.0',
        id: 1,
        error: {
          code: -32022,
          message: 'Unsupported protocol version',
          data: { supported: ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26'], requested: '1900-01-01' },
        },
      },
    });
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

  it('tools/call runs on the mcp channel; a test field in the arguments is only an argument', async () => {
    const seen = vi.fn(async (_input: unknown, _ctx: unknown) => ({ resultType: 'complete' as const, structuredContent: {} }));
    const probe = defineCapability({
      name: 'probe',
      inputSchema: v.object({}),
      outputSchema: v.object({}),
      annotations: { readOnlyHint: true },
      handler: seen,
    });
    const ai = shopAI({ capabilities: [faq, problem, orders, secret, contact, openCart, probe], testers: { fact: 'can:signed-in', op: 'truthy' } });
    const res = await handleMcp(
      {
        method: 'POST',
        path: '',
        headers: new Headers({ authorization: 'Bearer own' }),
        body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'probe', arguments: { test: { draft: true } } } },
      },
      { ...options(), ai }
    );
    expect(res.status).toBe(200);
    expect((seen.mock.calls[0]![1] as { channel: string }).channel).toBe('mcp');
    // no test turn: MCP never opens the test mode
    expect(stores.log.every((turn) => !turn.test)).toBe(true);
  });

  it("tools/call: the platform is built per call from the agent's user (its role read asynchronously)", async () => {
    const seen = vi.fn(async (_input: unknown, _ctx: unknown) => ({ resultType: 'complete' as const, structuredContent: {} }));
    const probe = defineCapability({
      name: 'probe',
      inputSchema: v.object({}),
      outputSchema: v.object({}),
      annotations: { readOnlyHint: true },
      handler: seen,
    });
    const platform = vi.fn(async (agent: AgentToken) => ({ uid: agent.sub, userRole: agent.sub === 'u1' ? 'admin' : 'user' }));
    const res = await handleMcp(
      {
        method: 'POST',
        path: '',
        headers: new Headers({ authorization: 'Bearer full' }),
        body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'probe', arguments: {} } },
      },
      { ...options(), ai: shopAI({ capabilities: [faq, problem, orders, secret, contact, openCart, probe] }), platform } as McpOptions<unknown>
    );
    expect(res.status).toBe(200);
    expect(platform).toHaveBeenCalledWith(tokens.full);
    expect((seen.mock.calls[0]![1] as { platform: unknown }).platform).toEqual({ uid: 'u1', userRole: 'admin' });
  });

  it('a capability offered everywhere but mcp: never in tools/list, an unknown tool on tools/call', async () => {
    const settle = vi.fn(async () => ({ resultType: 'complete' as const, structuredContent: {} }));
    const personal = defineCapability({
      name: 'settle',
      inputSchema: v.object({}),
      outputSchema: v.object({}),
      annotations: { readOnlyHint: true },
      offeredOn: ['chat', 'button', 'api'],
      handler: settle,
    });
    const ai = shopAI({ capabilities: [faq, problem, orders, secret, contact, openCart, personal] });
    const call = (method: string, params?: Record<string, unknown>) =>
      handleMcp(
        {
          method: 'POST',
          path: '',
          headers: new Headers({ authorization: 'Bearer full' }),
          body: { jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) },
        },
        { ...options(), ai }
      );
    const listed = ((await call('tools/list')).body as { result: { tools: { name: string }[] } }).result.tools;
    expect(listed.map((t) => t.name)).toEqual(['faq', 'problem', 'orders', 'contact']);
    expect((await call('tools/call', { name: 'settle', arguments: {} })).body).toMatchObject({
      error: { code: -32602, message: 'Unknown tool: settle' },
    });
    expect(settle).not.toHaveBeenCalled();
  });

  it("a capability that is a button only: never in tools/list, an unknown tool on tools/call", async () => {
    const pressed = vi.fn(async () => ({ resultType: 'complete' as const, structuredContent: {} }));
    const windowOnly = defineCapability({
      name: 'pressed',
      inputSchema: v.object({}),
      outputSchema: v.object({}),
      annotations: { readOnlyHint: true },
      offeredOn: ['button'],
      handler: pressed,
    });
    const ai = shopAI({ capabilities: [faq, problem, orders, secret, contact, openCart, windowOnly] });
    const call = (method: string, params?: Record<string, unknown>) =>
      handleMcp(
        {
          method: 'POST',
          path: '',
          headers: new Headers({ authorization: 'Bearer full' }),
          body: { jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) },
        },
        { ...options(), ai }
      );
    const listed = ((await call('tools/list')).body as { result: { tools: { name: string }[] } }).result.tools;
    expect(listed.map((t) => t.name)).not.toContain('pressed');
    expect((await call('tools/call', { name: 'pressed', arguments: {} })).body).toMatchObject({
      error: { code: -32602, message: 'Unknown tool: pressed' },
    });
    expect(pressed).not.toHaveBeenCalled();
  });

  it('a capability offered on api and mcp only: a tool when its when holds; a missing field is a tool error; valid input waits for approval', async () => {
    const ai = shopAI({ capabilities: [faq, problem, orders, secret, contact, openCart, parcelLabel] });
    const call = (token: string, method: string, params?: Record<string, unknown>) =>
      handleMcp(
        {
          method: 'POST',
          path: '',
          headers: new Headers({ authorization: `Bearer ${token}` }),
          body: { jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) },
        },
        { ...options(), ai }
      );
    const names = async (token: string) =>
      ((await call(token, 'tools/list')).body as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);
    expect(await names('full')).toContain('parcelLabel');
    // u2 lacks orders:view: parcelLabel's when is false
    expect(await names('narrow')).not.toContain('parcelLabel');
    const missing = await call('full', 'tools/call', {
      name: 'parcelLabel',
      arguments: { lineIds: ['11111111-1111-4111-8111-111111111111'] },
      _meta: { idempotencyKey: 'k-1' },
    });
    expect(missing.body).toMatchObject({ result: { resultType: 'complete', isError: true } });
    const asked = await call('full', 'tools/call', {
      name: 'parcelLabel',
      arguments: { lineIds: ['11111111-1111-4111-8111-111111111111'], box: { length: 30, width: 20, height: 10 } },
      _meta: { idempotencyKey: 'k-2' },
    });
    expect(asked.body).toMatchObject({ result: { resultType: 'task' } });
  });

  it('a writing tool asks its idempotency key as an argument: standard clients send no _meta', async () => {
    const listed = (await rpc('full', 'tools/list')).body as { result: { tools: Array<{ name: string; inputSchema: { required?: string[] } }> } };
    const required = (name: string) => listed.result.tools.find((tool) => tool.name === name)!.inputSchema.required ?? [];
    expect(required('problem')).toContain('idempotencyKey');
    expect(required('faq')).not.toContain('idempotencyKey');

    const res = await rpc('full', 'tools/call', { name: 'problem', arguments: { text: 'x', idempotencyKey: 'k-arg' } });
    expect(res.body).not.toMatchObject({ result: { isError: true } });
    expect(res.body).not.toHaveProperty('error');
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
  describe('file arguments (io.modelcontextprotocol/files)', () => {
    const seen = vi.fn();
    const snap = defineCapability({
      name: 'snap',
      description: 'Sending a photo',
      inputSchema: v.object({ photo: v.optional(aiFile({ accept: ['image/jpeg'], maxSize: 100 })), note: v.optional(v.string()) }),
      outputSchema: v.object({}),
      annotations: { readOnlyHint: false, destructiveHint: false },
      files: 'ai_reports',
      handler: async (input) => {
        seen(input);
        return { resultType: 'complete', structuredContent: {} };
      },
    });
    const photo = { id: 'p1', name: 'a.jpg', mimeType: 'image/jpeg', size: 5 };
    const CLIENT = { 'io.modelcontextprotocol/clientCapabilities': { extensions: { [AI_FILES_EXTENSION]: {} } } };
    const texts = (language: string) => {
      const base = frameworkTexts(language);
      return base && { ...base, 'capability.files.failed': 'File failed', 'capability.snap.title': 'Snap' };
    };
    const tool = (params: Record<string, unknown>) =>
      handleMcp(
        {
          method: 'POST',
          path: '',
          headers: new Headers({ authorization: 'Bearer full' }),
          body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'snap', ...params } },
        },
        { ...options(), frameworkTexts: texts }
      );

    beforeEach(() => {
      seen.mockClear();
      ai = shopAI({ capabilities: [faq, problem, orders, secret, contact, openCart, snap] });
    });

    it('a call with files from a client that does not declare the extension is -32021, HTTP 400, naming what it lacks', async () => {
      const wanted = { jsonrpc: '2.0', id: 1, error: {
        code: -32021,
        message: 'Missing required client capability',
        data: { requiredCapabilities: { extensions: { [AI_FILES_EXTENSION]: { upload: {} } } } },
      } };
      for (const params of [
        { arguments: { photo, idempotencyKey: 'k-1' } },
        // other extensions declared, not this one
        { arguments: { photo, idempotencyKey: 'k-1' }, _meta: { 'io.modelcontextprotocol/clientCapabilities': { extensions: { 'other/ext': {} } } } },
        { arguments: { photo, idempotencyKey: 'k-1' }, _meta: { 'io.modelcontextprotocol/clientCapabilities': {} } },
      ]) {
        const res = await tool(params);
        expect(res).toEqual({ status: 400, body: wanted });
      }
      expect(seen).not.toHaveBeenCalled();
      // no file sent: the client needs nothing
      expect((await tool({ arguments: { note: 'hi', idempotencyKey: 'k-2' } })).body).toMatchObject({
        result: { resultType: 'complete' },
      });
    });

    it('with the extension: upload_required first (the file ids as text), then the same call with params.requestState runs the handler', async () => {
      const first = await tool({ arguments: { photo, idempotencyKey: 'k-3' }, _meta: CLIENT });
      expect(first.status).toBe(200);
      const { result } = first.body as { result: { resultType: string; uploads: { fileId: string; url: string }[]; requestState: string; content: unknown } };
      expect(result).toMatchObject({
        resultType: 'upload_required',
        uploads: [{ fileId: 'p1', headers: { 'Content-Type': 'image/jpeg' }, credentials: 'omit' }],
        content: [{ type: 'text', text: '["p1"]' }],
      });
      expect(typeof result.requestState).toBe('string');
      expect(seen).not.toHaveBeenCalled();

      const path = result.uploads[0]!.url.replace('memory://upload/', '');
      expect(path).toMatch(/^ai_reports\/u1\/[0-9a-f-]{36}\.jpg$/);
      stores.fileRows.set(path, { mimeType: 'image/jpeg', bytes: new Uint8Array(5) });
      const second = await tool({ arguments: { photo, idempotencyKey: 'k-3' }, requestState: result.requestState, _meta: CLIENT });
      expect(second.body).toMatchObject({ result: { resultType: 'complete', structuredContent: {} } });
      expect(seen).toHaveBeenCalledWith({ photo: expect.objectContaining({ private: true, path, filename: 'a.jpg', size: 5 }) });
    });

    it('a state that is not this caller\'s for this call is -32602', async () => {
      const res = await tool({ arguments: { photo, idempotencyKey: 'k-4' }, requestState: 'forged', _meta: CLIENT });
      expect(res.body).toMatchObject({ error: { code: -32602, message: 'Invalid request state' } });
      expect(seen).not.toHaveBeenCalled();
    });
  });
});
