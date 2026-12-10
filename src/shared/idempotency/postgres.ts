// packages/functions/src/shared/idempotency/postgres.ts

/**
 * @fileoverview Idempotency keys on Postgres (Supabase)
 * @description The `idempotency` table and its three service-role-only SQL functions, one atomic
 * statement each: `idempotency_begin`, `idempotency_finish`, `idempotency_release` (rules:
 * `./index.ts`). Shipped verbatim as the CLI Supabase template migration `*_idempotency.sql`.
 *
 * @version 0.1.0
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

/**
 * SQL required by {@link postgresIdempotencyKeys}: the `idempotency` table (key = caller +
 * operation + key), and the functions `idempotency_begin` / `idempotency_finish` /
 * `idempotency_release`. The table of the first shape (`idempotency_key`, `result`: no caller,
 * no fingerprint, so none of its rows can be replayed under these rules) is replaced. The
 * template's `cleanup-idempotency` cron deletes rows past `expires_at`.
 *
 * @version 0.1.0
 * @since 0.5.0
 */
export const IDEMPOTENCY_SQL = `
-- The first shape (id, operation, idempotency_key, result, processed_by) has no caller and no
-- fingerprint: its rows (24 h cache) cannot be replayed safely, so the table is recreated.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'idempotency' AND column_name = 'idempotency_key'
  ) THEN
    DROP TABLE public.idempotency;
  END IF;
END;
$$;

CREATE TABLE IF NOT EXISTS public.idempotency (
  caller       TEXT        NOT NULL,
  operation    TEXT        NOT NULL,
  key          TEXT        NOT NULL CHECK (char_length(key) BETWEEN 1 AND 255),
  fingerprint  TEXT        NOT NULL,
  owner_token  UUID        NOT NULL,
  locked_until TIMESTAMPTZ NOT NULL,
  response     JSONB,
  expires_at   TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (caller, operation, key)
);

-- Only service_role accesses this table
ALTER TABLE public.idempotency ENABLE ROW LEVEL SECURITY;

CREATE INDEX IF NOT EXISTS idx_idempotency_expires ON public.idempotency (expires_at);

COMMENT ON TABLE public.idempotency IS 'Idempotency keys of writes through server functions: the first input fingerprint, the lease while running, the completed response replayed until expires_at';

-- The functions below run as the caller (SECURITY INVOKER) and refuse every
-- role but service_role. EXECUTE is deliberately not revoked: on Supabase
-- Postgres 17.6.1.x a permission-denied function call by anon/authenticated
-- crashes the backend (signal 11), which restarts every connection.
CREATE OR REPLACE FUNCTION public.idempotency_assert_service_role()
RETURNS VOID
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF current_user IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'idempotency is reserved to service_role (current role: %)', current_user
      USING ERRCODE = 'insufficient_privilege';
  END IF;
END;
$$;

-- Take a free, expired or abandoned (lease over) key for p_owner_token, else
-- report it: {state: new | running | mismatch | done, response}.
CREATE OR REPLACE FUNCTION public.idempotency_begin(
  p_caller            TEXT,
  p_operation         TEXT,
  p_key               TEXT,
  p_fingerprint       TEXT,
  p_owner_token       UUID,
  p_retention_seconds INTEGER,
  p_lease_seconds     INTEGER
)
RETURNS JSONB
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_fingerprint TEXT;
  v_response    JSONB;
BEGIN
  PERFORM public.idempotency_assert_service_role();

  INSERT INTO public.idempotency (caller, operation, key, fingerprint, owner_token, locked_until, response, expires_at)
  VALUES (p_caller, p_operation, p_key, p_fingerprint, p_owner_token,
          clock_timestamp() + make_interval(secs => p_lease_seconds), NULL,
          clock_timestamp() + make_interval(secs => p_retention_seconds))
  ON CONFLICT (caller, operation, key) DO UPDATE
    SET fingerprint  = EXCLUDED.fingerprint,
        owner_token  = EXCLUDED.owner_token,
        locked_until = EXCLUDED.locked_until,
        response     = NULL,
        expires_at   = EXCLUDED.expires_at
    WHERE idempotency.expires_at <= clock_timestamp()
       OR (idempotency.response IS NULL AND idempotency.locked_until <= clock_timestamp());
  IF FOUND THEN
    RETURN jsonb_build_object('state', 'new');
  END IF;

  SELECT fingerprint, response INTO v_fingerprint, v_response
  FROM public.idempotency
  WHERE caller = p_caller AND operation = p_operation AND key = p_key;
  IF v_fingerprint IS DISTINCT FROM p_fingerprint THEN
    RETURN jsonb_build_object('state', 'mismatch');
  END IF;
  IF v_response IS NULL THEN
    RETURN jsonb_build_object('state', 'running');
  END IF;
  RETURN jsonb_build_object('state', 'done', 'response', v_response);
END;
$$;

-- Save the completed response of p_owner_token's run. False when it no longer holds the key.
CREATE OR REPLACE FUNCTION public.idempotency_finish(
  p_caller      TEXT,
  p_operation   TEXT,
  p_key         TEXT,
  p_owner_token UUID,
  p_response    JSONB
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  PERFORM public.idempotency_assert_service_role();

  UPDATE public.idempotency
     SET response = p_response
   WHERE caller = p_caller AND operation = p_operation AND key = p_key
     AND owner_token = p_owner_token AND response IS NULL;
  RETURN FOUND;
END;
$$;

-- Free p_owner_token's running key after a failure. False when it no longer holds it.
CREATE OR REPLACE FUNCTION public.idempotency_release(
  p_caller      TEXT,
  p_operation   TEXT,
  p_key         TEXT,
  p_owner_token UUID
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  PERFORM public.idempotency_assert_service_role();

  DELETE FROM public.idempotency
   WHERE caller = p_caller AND operation = p_operation AND key = p_key
     AND owner_token = p_owner_token AND response IS NULL;
  RETURN FOUND;
END;
$$;
`;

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
