/**
 * @fileoverview Unit tests of the provider-free idempotency rules (`readIdempotencyKey`,
 * `idempotent`, the memory store), the Postgres store's RPC calls and the CLI template migration.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, it, expect, vi } from 'vitest';

import { DoNotDevError } from '../../errorHandling.js';
import { idempotent, memoryIdempotencyKeys, readIdempotencyKey } from '../index.js';
import { IDEMPOTENCY_SQL, postgresIdempotencyKeys } from '../postgres.js';

const failure = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e as DoNotDevError;
  }
  throw new Error('expected a rejection');
};

describe('readIdempotencyKey', () => {
  it('the header wins over the body field', () => {
    expect(readIdempotencyKey('h-1', { idempotencyKey: 'b-1' })).toBe('h-1');
  });

  it('the body field is used when there is no header', () => {
    expect(readIdempotencyKey(null, { idempotencyKey: 'b-1' })).toBe('b-1');
    expect(readIdempotencyKey(undefined, { idempotencyKey: 'b-1' })).toBe('b-1');
  });

  it('is null when neither is sent', () => {
    expect(readIdempotencyKey(null, {})).toBeNull();
    expect(readIdempotencyKey(null, undefined)).toBeNull();
  });

  it.each([
    ['empty', ''],
    ['over 255 characters', 'k'.repeat(256)],
    ['with a space', 'a b'],
    ['non-ASCII', 'clé'],
  ])('refuses a key %s', (_label, key) => {
    for (const read of [() => readIdempotencyKey(key, {}), () => readIdempotencyKey(null, { idempotencyKey: key })]) {
      try {
        read();
        throw new Error('expected a throw');
      } catch (e) {
        expect(e).toBeInstanceOf(DoNotDevError);
        expect(e).toMatchObject({ code: 'invalid-argument', details: { reason: 'idempotency-key-invalid' } });
      }
    }
  });
});

describe('idempotent (memory store)', () => {
  const request = (over: Partial<Parameters<typeof idempotent>[1]> = {}) => ({
    caller: 'u1',
    operation: 'create_x',
    key: 'k1',
    input: { a: 1 },
    ...over,
  });

  it('without a key it runs every time', async () => {
    const keys = memoryIdempotencyKeys();
    const run = vi.fn(async () => ({ n: 1 }));
    await idempotent(keys, request({ key: null }), run);
    await idempotent(keys, request({ key: null }), run);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('the first call runs and saves; the same key and input replays without running', async () => {
    const keys = memoryIdempotencyKeys();
    const run = vi.fn(async () => ({ n: run.mock.calls.length }));
    expect(await idempotent(keys, request(), run)).toEqual({ n: 1 });
    expect(await idempotent(keys, request(), run)).toEqual({ n: 1 });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('the same key with another input is refused (validation-failed, idempotency-key-reused)', async () => {
    const keys = memoryIdempotencyKeys();
    const run = vi.fn(async () => ({}));
    await idempotent(keys, request(), run);
    const error = await failure(idempotent(keys, request({ input: { a: 2 } }), run));
    expect(error).toMatchObject({ code: 'validation-failed', details: { reason: 'idempotency-key-reused' } });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('a second call while the first runs gets already-exists (idempotency-in-progress)', async () => {
    const keys = memoryIdempotencyKeys();
    let finish!: () => void;
    const first = idempotent(keys, request(), () => new Promise<{ ok: true }>((r) => (finish = () => r({ ok: true }))));
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    const error = await failure(idempotent(keys, request(), async () => ({ ok: true })));
    expect(error).toMatchObject({ code: 'already-exists', details: { reason: 'idempotency-in-progress' } });
    finish();
    await first;
  });

  it('a throw releases the key: the retry runs again', async () => {
    const keys = memoryIdempotencyKeys();
    const run = vi.fn<() => Promise<{ n: number }>>();
    run.mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce({ n: 2 });
    await expect(idempotent(keys, request(), run)).rejects.toThrow('boom');
    expect(await idempotent(keys, request(), run)).toEqual({ n: 2 });
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('a result that is not completed is returned but not saved', async () => {
    const keys = memoryIdempotencyKeys();
    const run = vi.fn(async () => ({ status: 500 }));
    const completed = (r: { status: number }) => r.status < 500;
    expect(await idempotent(keys, request(), run, completed)).toEqual({ status: 500 });
    await idempotent(keys, request(), run, completed);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('the scope is caller + operation + key', async () => {
    const keys = memoryIdempotencyKeys();
    const run = vi.fn(async () => ({}));
    await idempotent(keys, request(), run);
    await idempotent(keys, request({ caller: 'u2' }), run);
    await idempotent(keys, request({ operation: 'update_x' }), run);
    expect(run).toHaveBeenCalledTimes(3);
  });

  it('after retentionMs the key is reusable', async () => {
    let at = 1_000_000;
    const keys = memoryIdempotencyKeys({ now: () => new Date(at) });
    const run = vi.fn(async () => ({ n: run.mock.calls.length }));
    await idempotent(keys, request({ retentionMs: 1000 }), run);
    at += 999;
    await idempotent(keys, request({ retentionMs: 1000 }), run);
    expect(run).toHaveBeenCalledTimes(1);
    at += 2;
    expect(await idempotent(keys, request({ input: { a: 2 }, retentionMs: 1000 }), run)).toEqual({ n: 2 });
    expect(run).toHaveBeenCalledTimes(2);
  });
});

describe('postgresIdempotencyKeys', () => {
  const scope = { caller: 'u1', operation: 'create_x', key: 'k1' };
  const store = (result: { data?: unknown; error?: { message: string } | null }) => {
    const rpc = vi.fn(async () => ({ data: null, error: null, ...result }));
    return { rpc, keys: postgresIdempotencyKeys({ rpc } as never) };
  };

  it('begin calls idempotency_begin with a fresh owner token and returns it for a new key', async () => {
    const { rpc, keys } = store({ data: { state: 'new' } });
    const begun = await keys.begin(scope, 'fp', 90_500);
    expect(rpc).toHaveBeenCalledWith('idempotency_begin', {
      p_caller: 'u1',
      p_operation: 'create_x',
      p_key: 'k1',
      p_fingerprint: 'fp',
      p_owner_token: expect.any(String),
      p_retention_seconds: 91,
      p_lease_seconds: 420,
    });
    const args = (rpc.mock.calls[0] as unknown as [string, { p_owner_token: string }])[1];
    expect(begun).toEqual({ state: 'new', owner: args.p_owner_token });
  });

  it('begin returns the other states as the SQL function answers them', async () => {
    expect(await store({ data: { state: 'running' } }).keys.begin(scope, 'fp', 1000)).toEqual({ state: 'running' });
    expect(await store({ data: { state: 'mismatch' } }).keys.begin(scope, 'fp', 1000)).toEqual({ state: 'mismatch' });
    expect(
      await store({ data: { state: 'done', response: { id: 1 } } }).keys.begin(scope, 'fp', 1000)
    ).toEqual({ state: 'done', response: { id: 1 } });
  });

  it('finish calls idempotency_finish', async () => {
    const { rpc, keys } = store({ data: true });
    expect(await keys.finish(scope, 'tok', { id: 1 })).toBe(true);
    expect(rpc).toHaveBeenCalledWith('idempotency_finish', {
      p_caller: 'u1',
      p_operation: 'create_x',
      p_key: 'k1',
      p_owner_token: 'tok',
      p_response: { id: 1 },
    });
  });

  it('release calls idempotency_release', async () => {
    const { rpc, keys } = store({ data: false });
    expect(await keys.release(scope, 'tok')).toBe(false);
    expect(rpc).toHaveBeenCalledWith('idempotency_release', {
      p_caller: 'u1',
      p_operation: 'create_x',
      p_key: 'k1',
      p_owner_token: 'tok',
    });
  });

  it('throws on an RPC error', async () => {
    const { keys } = store({ error: { message: 'denied' } });
    await expect(keys.begin(scope, 'fp', 1000)).rejects.toThrow('idempotency_begin failed: denied');
    await expect(keys.finish(scope, 'tok', {})).rejects.toThrow('idempotency_finish failed: denied');
    await expect(keys.release(scope, 'tok')).rejects.toThrow('idempotency_release failed: denied');
  });
});

describe('the CLI template migration', () => {
  const migration = readFileSync(
    fileURLToPath(
      new URL(
        '../../../../../cli/templates/functions-supabase/supabase/migrations/20250101000000_idempotency.sql',
        import.meta.url
      )
    ),
    'utf8'
  );
  const body = migration.slice(migration.indexOf('\n\n') + 2);

  it('ships IDEMPOTENCY_SQL verbatim', () => {
    expect(IDEMPOTENCY_SQL.trim()).toBe(body.trim());
  });

  it('has no REVOKE, and every function but the guard starts with the service-role guard', () => {
    expect(IDEMPOTENCY_SQL).not.toContain('REVOKE');
    const functions = IDEMPOTENCY_SQL.split('CREATE OR REPLACE FUNCTION ').slice(1);
    expect(functions).toHaveLength(4);
    for (const fn of functions) {
      if (fn.startsWith('public.idempotency_assert_service_role')) continue;
      const afterBegin = fn.slice(fn.indexOf('\nBEGIN\n') + 7).trimStart();
      expect(afterBegin.startsWith('PERFORM public.idempotency_assert_service_role();')).toBe(true);
    }
  });
});
