// packages/functions/src/shared/idempotency/postgres.ts

/**
 * @fileoverview Idempotency keys on Postgres (Supabase)
 * @description The `idempotency` table and its three service-role-only SQL functions, one atomic
 * statement each: `idempotency_begin`, `idempotency_finish`, `idempotency_release` (rules:
 * `./index.ts`). Its SQL is `IDEMPOTENCY_SQL` (`./sql.ts`), applied by `dn deploy`.
 *
 * @version 0.2.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import * as v from 'valibot';

import type { IdempotencyKeys } from './index.js';

/**
 * How long a running key is held: the longest Supabase Edge Function run (400 s wall clock on
 * paid plans, https://supabase.com/docs/guides/functions/limits, checked 2026-11-04) plus a
 * margin. A run killed by the platform frees its key at most this long after it started.
 *
 * @version 0.1.0
 * @since 0.5.0
 */
export const POSTGRES_IDEMPOTENCY_LEASE_MS = 7 * 60 * 1000;

export { IDEMPOTENCY_SQL } from './sql.js';

const BeginSchema = v.variant('state', [
  v.object({ state: v.literal('new') }),
  v.object({ state: v.picklist(['running', 'mismatch']) }),
  v.object({ state: v.literal('done'), response: v.unknown() }),
]);

/**
 * Idempotency keys on Postgres. Requires {@link IDEMPOTENCY_SQL}.
 *
 * @param admin - Supabase client with the service role (the functions refuse any other role)
 * @returns The store
 *
 * @version 0.1.0
 * @since 0.5.0
 */
export function postgresIdempotencyKeys(
  admin: SupabaseClient
): IdempotencyKeys {
  const rpc = async (
    fn: string,
    args: Record<string, unknown>
  ): Promise<unknown> => {
    const { data, error } = await admin.rpc(fn, args);
    if (error) throw new Error(`[idempotency] ${fn} failed: ${error.message}`);
    return data;
  };
  const owned = async (fn: string, args: Record<string, unknown>) =>
    v.parse(v.boolean(), await rpc(fn, args));
  return {
    async begin(scope, fingerprint, retentionMs) {
      const owner = crypto.randomUUID();
      const begun = v.parse(
        BeginSchema,
        await rpc('idempotency_begin', {
          p_caller: scope.caller,
          p_operation: scope.operation,
          p_key: scope.key,
          p_fingerprint: fingerprint,
          p_owner_token: owner,
          p_retention_seconds: Math.ceil(retentionMs / 1000),
          p_lease_seconds: POSTGRES_IDEMPOTENCY_LEASE_MS / 1000,
        })
      );
      return begun.state === 'new' ? { state: 'new', owner } : begun;
    },
    finish: (scope, owner, response) =>
      owned('idempotency_finish', {
        p_caller: scope.caller,
        p_operation: scope.operation,
        p_key: scope.key,
        p_owner_token: owner,
        p_response: response,
      }),
    release: (scope, owner) =>
      owned('idempotency_release', {
        p_caller: scope.caller,
        p_operation: scope.operation,
        p_key: scope.key,
        p_owner_token: owner,
      }),
  };
}
