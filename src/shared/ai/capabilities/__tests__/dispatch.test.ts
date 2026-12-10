// packages/functions/src/shared/ai/capabilities/__tests__/dispatch.test.ts
// The `ai` function's paths: sub-path parsing, the operation named before auth (rate-limit
// operation id and limits per path, 404 unknown or browser capability, 405 wrong method, the MCP
// path), GET describe / openapi.json, POST dispatch with the endpoints' status codes, and the
// task expiry rule of tasks.ts.

import { AI_ROUTE } from '@donotdev/core/server';
import { beforeEach, describe, expect, it } from 'vitest';

import { aiOperation, aiSubpath, describeAI, dispatchAI } from '../dispatch';
import type { AIOperation } from '../dispatch';
import type { MemoryAIStores } from '../stores';
import { openTask, readTask, taskResult } from '../tasks';
import {
  clock,
  fakeCounters,
  fakeJev,
  frameworkTexts,
  freshStores,
  guest,
  now,
  shopAI,
  user,
} from './aiFixture';

let stores: MemoryAIStores;

const op = (method: string, path: string, ai = shopAI()) => aiOperation(ai, method, path);

describe('aiSubpath / aiOperation', () => {
  it('reads the path after the function, whatever the prefix', () => {
    expect(aiSubpath('/ai/list', '')).toBe('list');
    expect(aiSubpath('/functions/v1/ai/describe', '?language=fr')).toBe('describe?language=fr');
    expect(aiSubpath('/ai', '')).toBe('');
    expect(aiSubpath('/ai/mcp/.well-known/oauth-protected-resource', '')).toBe('mcp/.well-known/oauth-protected-resource');
  });

  it('names each POST path with its own rate-limit operation and limits', () => {
    const cheap = { user: AI_ROUTE.CHEAP_RATE_LIMIT, guest: AI_ROUTE.CHEAP_RATE_LIMIT };
    expect(op('POST', 'list')).toEqual({ kind: 'post', name: 'list', operation: 'ai-list', limits: cheap });
    expect(op('POST', 'route')).toMatchObject({
      operation: 'ai-route',
      limits: { user: AI_ROUTE.RATE_LIMIT, guest: AI_ROUTE.GUEST_RATE_LIMIT },
    });
    expect(op('POST', 'faq')).toMatchObject({ operation: 'ai-faq', limits: cheap });
    const tight = { maxAttempts: 1, windowMs: 1000, blockDurationMs: 1000 };
    const ai = shopAI({ rateLimits: { faq: { user: tight, guest: tight }, route: { user: tight, guest: tight } } });
    expect(op('POST', 'faq', ai)).toMatchObject({ limits: { user: tight, guest: tight } });
    expect(op('POST', 'route', ai)).toMatchObject({ limits: { user: tight } });
  });

  it('404 unknown path or browser capability; 405 wrong method; GET and MCP paths', () => {
    expect(op('POST', 'nope')).toMatchObject({ status: 404 });
    expect(op('POST', 'openCart')).toMatchObject({ status: 404 });
    expect(op('POST', '')).toMatchObject({ status: 404 });
    expect(op('POST', 'event')).toMatchObject({ status: 404 });
    expect(op('GET', 'list')).toMatchObject({ status: 405, headers: { Allow: 'POST' } });
    expect(op('POST', 'describe')).toMatchObject({ status: 405, headers: { Allow: 'GET' } });
    expect(op('GET', 'describe?language=fr')).toMatchObject({ kind: 'get', name: 'describe' });
    expect(op('GET', 'openapi.json')).toMatchObject({ kind: 'get', name: 'openapi' });
    expect(op('POST', 'mcp')).toEqual({ kind: 'mcp', path: '' });
    expect(op('GET', 'mcp/.well-known/oauth-protected-resource')).toEqual({
      kind: 'mcp',
      path: '.well-known/oauth-protected-resource',
    });
  });
});

describe('describeAI / dispatchAI', () => {
  beforeEach(() => {
    clock.at = Date.parse('2026-12-09T10:00:00Z');
    stores = freshStores({ disabled: ['orders'], approval: {}, texts: {} });
  });

  const get = (path: string) =>
    describeAI(shopAI(), op('GET', path) as Extract<AIOperation, { kind: 'get' }>, {
      stores,
      frameworkTexts,
      serverUrl: 'https://x.supabase.co/functions/v1',
    });

  it('GET describe: the catalogue without browser or disabled capabilities; openapi.json; bad language 400', async () => {
    const described = await get('describe?language=en');
    expect(described.status).toBe(200);
    expect((described.body as { tools: { name: string }[] }).tools.map((t) => t.name)).toEqual([
      'faq', 'problem', 'secret', 'contact',
    ]);
    const openapi = await get('openapi.json');
    expect(openapi.body).toMatchObject({ openapi: '3.1.0', paths: { '/ai/problem': { post: { operationId: 'problem' } } } });
    expect((await get('describe?language=../x')).status).toBe(400);
  });

  const post = async (path: string, body: unknown, identity = user, headers: Record<string, string> = {}) =>
    dispatchAI(
      shopAI(),
      op('POST', path) as Extract<AIOperation, { kind: 'post' }>,
      { headers: new Headers(headers), body, identity },
      { stores, platform: null, frameworkTexts, jev: fakeJev().jev, counters: fakeCounters(), spend: async () => true }
    );

  it('POST: list 200, route 400 malformed, capability 403 / 400 / 409-free replay / 422 through the key header', async () => {
    const listed = await post('list', { contextId: null, language: 'en' });
    expect(listed.status).toBe(200);
    const contextId = (listed.body as { contextId: string }).contextId;
    expect((await post('route', { contextId })).status).toBe(400);
    const call = (args: Record<string, unknown>, key?: string, identity = user) =>
      post('problem', { contextId, language: 'en', arguments: args }, identity, key ? { 'idempotency-key': key } : {});
    expect((await call({ text: 'x' })).status).toBe(400);
    expect(await call({ text: 'x' }, 'k1')).toMatchObject({ status: 200, body: { resultType: 'complete', _meta: { seq: 1 } } });
    // the replay carries the seq saved with the result, and logs nothing new
    expect(await call({ text: 'x' }, 'k1')).toMatchObject({
      status: 200,
      body: { structuredContent: { received: true }, _meta: { seq: 1 } },
    });
    expect(stores.log).toHaveLength(1);
    expect((await call({ text: 'y' }, 'k1')).status).toBe(422);
    expect((await call({ text: 'x' }, 'k2', guest)).status).toBe(403);
  });
});

describe('tasks', () => {
  beforeEach(() => {
    clock.at = Date.parse('2026-12-09T10:00:00Z');
    stores = freshStores();
  });

  it('a working task past its expiry reads as failed; once settled it cannot move again', async () => {
    const opened = await openTask(
      stores,
      { capability: 'problem', contextId: 'c', requester: user, input: { text: 'x' }, language: 'en', ttlMs: 1000 },
      now
    );
    const taskId = (opened as { task: { taskId: string } }).task.taskId;
    expect(opened).toEqual({ resultType: 'task', task: { taskId, ttlMs: 1000, status: 'working' } });
    clock.at += 400;
    expect(taskResult((await readTask(stores, taskId, now))!, now)).toMatchObject({ task: { ttlMs: 600, status: 'working' } });
    clock.at += 601;
    const expired = (await readTask(stores, taskId, now))!;
    expect(expired.status).toBe('failed');
    expect(taskResult(expired, now)).toMatchObject({ task: { ttlMs: 0, status: 'failed' } });
    expect(await stores.tasks.transition(taskId, 'working', 'completed')).toBe(false);
    expect(await readTask(stores, 'unknown', now)).toBeNull();
  });
});
