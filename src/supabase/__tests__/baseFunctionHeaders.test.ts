/**
 * @fileoverview Unit tests of `createSupabaseHandler`'s request headers and errors: the
 * handler reads the request's headers (`ctx.headers`), the CORS preflight allows
 * `idempotency-key`, a `DoNotDevError` answers its code's status with `details.reason` as the
 * body code, and any other error keeps the status guessed from its message. A body over
 * `MAX_BODY_BYTES` gets 413.
 */

import * as v from 'valibot';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const rpc = vi.fn();

vi.mock('@supabase/supabase-js', () => ({
  createClient: vi.fn(() => ({ auth: { getUser: vi.fn() }, rpc })),
}));

import { DoNotDevError } from '../../shared/errorHandling.js';
import { createSupabaseHandler, MAX_BODY_BYTES } from '../baseFunction.js';

const ENV = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_SECRET_KEY: 'secret',
};
const LIMIT = { maxAttempts: 10, windowMs: 60_000, blockDurationMs: 60_000 };

function request(method = 'POST', headers: Record<string, string> = {}): Request {
  return new Request('https://example.supabase.co/functions/v1/op', {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    ...(method === 'POST' ? { body: '{}' } : {}),
  });
}

function handler(run: (headers: { get(name: string): string | null }) => unknown) {
  return createSupabaseHandler(
    'op',
    v.object({}),
    async (_data, ctx) => run(ctx.headers),
    'guest',
    undefined,
    { guests: { rateLimit: LIMIT } }
  );
}

describe('createSupabaseHandler headers and errors', () => {
  beforeEach(() => {
    rpc.mockReset();
    rpc.mockResolvedValue({
      data: { allowed: true, remaining: 5, reset_at_epoch_ms: Date.now() + 60_000, block_remaining_seconds: null },
      error: null,
    });
    Object.assign(process.env, ENV);
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    for (const key of Object.keys(ENV)) delete process.env[key];
    vi.restoreAllMocks();
  });

  it('passes the request headers to the handler', async () => {
    const res = await handler((headers) => ({ key: headers.get('idempotency-key') }))(
      request('POST', { 'Idempotency-Key': 'k-1' })
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ key: 'k-1' });
  });

  it('allows the idempotency-key header in the CORS preflight', async () => {
    const res = await handler(() => ({}))(request('OPTIONS'));
    expect(res.status).toBe(204);
    expect(res.headers.get('Access-Control-Allow-Headers')).toContain('idempotency-key');
  });

  it('answers a DoNotDevError with its code status and code', async () => {
    const res = await handler(() => {
      throw new DoNotDevError('Not yours', 'permission-denied');
    })(request());
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Not yours', code: 'permission-denied' });
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
  });

  it('answers details.reason as the code, with the status of the error code (409, not 404)', async () => {
    const res = await handler(() => {
      throw new DoNotDevError('Call not found yet', 'already-exists', {
        details: { reason: 'idempotency-in-progress' },
      });
    })(request());
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'Call not found yet',
      code: 'idempotency-in-progress',
    });
  });

  it('hides the message of an internal DoNotDevError', async () => {
    const res = await handler(() => {
      throw new DoNotDevError('db password leaked', 'internal');
    })(request());
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: string };
    expect(body.error).not.toContain('password');
  });

  it('hides the message of an error a library raised, whatever its words', async () => {
    class DatabaseError extends Error {}
    const res = await handler(() => {
      throw new DatabaseError('permission denied for table secret_plans');
    })(request());
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });

  it('refuses a body over MAX_BODY_BYTES with 413', async () => {
    const run = vi.fn(() => ({}));
    const res = await handler(run)(
      new Request('https://example.supabase.co/functions/v1/op', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pad: 'x'.repeat(MAX_BODY_BYTES) }),
      })
    );
    expect(res.status).toBe(413);
    expect(run).not.toHaveBeenCalled();
  });

  it('any other error keeps the status guessed from its message', async () => {
    const notFound = await handler(() => {
      throw new Error('Order not found');
    })(request());
    expect(notFound.status).toBe(404);
    expect(await notFound.json()).toEqual({ error: 'Order not found' });
    const internal = await handler(() => {
      throw new Error('boom');
    })(request());
    expect(internal.status).toBe(500);
    expect(await internal.json()).toEqual({ error: 'Internal server error' });
  });
});
