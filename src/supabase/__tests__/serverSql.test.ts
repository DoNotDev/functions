// packages/functions/src/supabase/__tests__/serverSql.test.ts

/**
 * @fileoverview Tests for the composed server SQL (`@donotdev/functions/supabase/sql`)
 * @description The script `dn deploy` applies holds every SQL object the functions call by RPC
 * name and the cleanup cron jobs, is re-runnable, and loads without any dependency.
 *
 * @version 0.1.0
 * @since 0.6.0
 * @author AMBROISE PARK Consulting
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { WEBHOOK_EVENTS_SQL as WEBHOOK_FROM_STORE } from '../../shared/billing/supabaseIdempotency.js';
import { IDEMPOTENCY_SQL as IDEMPOTENCY_FROM_STORE } from '../../shared/idempotency/postgres.js';
import { RATE_LIMIT_CHECK_SQL as RATE_LIMIT_FROM_LIMITER } from '../utils/rateLimiter.js';
import {
  CLEANUP_JOBS_SQL,
  CRUD_BULK_SQL,
  IDEMPOTENCY_SQL,
  OPERATION_METRICS_SQL,
  RATE_LIMIT_CHECK_SQL,
  SUPABASE_SERVER_SQL,
  WEBHOOK_EVENTS_SQL,
} from '../sql.js';

const source = (relative: string): string =>
  readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');

/** The functions the code calls by name (`.rpc(` in the idempotency, webhook, rate limit and bulk modules). */
const RPC_FUNCTIONS = [
  'idempotency_begin',
  'idempotency_finish',
  'idempotency_release',
  'rate_limit_check',
  'crud_bulk',
  'webhook_event_reserve',
  'webhook_event_mark_processed',
  'webhook_event_release',
];

const CRON_JOBS = [
  'cleanup-idempotency',
  'cleanup-rate-limits',
  'cleanup-operation-metrics',
  'cleanup-webhook-events',
];

describe('SUPABASE_SERVER_SQL', () => {
  it.each(RPC_FUNCTIONS)('creates the function %s the functions call', (name) => {
    expect(SUPABASE_SERVER_SQL).toMatch(new RegExp(`CREATE OR REPLACE FUNCTION (public\\.)?${name}\\(`));
  });

  it.each(CRON_JOBS)('schedules the cron job %s', (name) => {
    expect(SUPABASE_SERVER_SQL).toContain(`'${name}'`);
    expect(SUPABASE_SERVER_SQL).toContain('CREATE EXTENSION IF NOT EXISTS pg_cron;');
  });

  it.each(['idempotency', 'rate_limits', 'operation_metrics', 'webhook_events'])(
    'creates the table %s with row level security',
    (table) => {
      expect(SUPABASE_SERVER_SQL).toMatch(new RegExp(`CREATE TABLE IF NOT EXISTS (public\\.)?${table} \\(`));
      expect(SUPABASE_SERVER_SQL).toMatch(new RegExp(`ALTER TABLE (public\\.)?${table} ENABLE ROW LEVEL SECURITY;`));
    }
  );

  it('is every constant, in order: tables and functions, then the cleanup jobs', () => {
    expect(SUPABASE_SERVER_SQL).toBe(
      [IDEMPOTENCY_SQL, RATE_LIMIT_CHECK_SQL, OPERATION_METRICS_SQL, WEBHOOK_EVENTS_SQL, CRUD_BULK_SQL, CLEANUP_JOBS_SQL].join('\n')
    );
  });

  it('is the current crud_bulk only: the superseded 4-argument signature is dropped, the 5-argument one runs as the caller', () => {
    expect(CRUD_BULK_SQL).toContain('DROP FUNCTION IF EXISTS crud_bulk(TEXT, JSONB, JSONB, JSONB);');
    expect(CRUD_BULK_SQL).toContain('p_expected_statuses JSONB');
    expect(CRUD_BULK_SQL).toContain('SECURITY INVOKER');
    expect(CRUD_BULK_SQL).not.toContain('SECURITY DEFINER');
    expect(CRUD_BULK_SQL).toContain('TO anon, authenticated;');
  });

  it('rate_limit_check is the hardened function: empty search_path, service_role only', () => {
    expect(RATE_LIMIT_CHECK_SQL).toContain("SET search_path = ''");
    expect(RATE_LIMIT_CHECK_SQL).toContain('FROM PUBLIC, anon, authenticated;');
    expect(RATE_LIMIT_CHECK_SQL).toContain('TO service_role;');
  });

  it('drops no table but the first-shape idempotency one, and truncates none', () => {
    expect(SUPABASE_SERVER_SQL.match(/DROP TABLE[^;]*;/g)).toEqual(['DROP TABLE public.idempotency;']);
    expect(SUPABASE_SERVER_SQL).not.toMatch(/\bTRUNCATE\b/);
  });

  it('keeps the individual constants exported where they always were', () => {
    expect(IDEMPOTENCY_FROM_STORE).toBe(IDEMPOTENCY_SQL);
    expect(WEBHOOK_FROM_STORE).toBe(WEBHOOK_EVENTS_SQL);
    expect(RATE_LIMIT_FROM_LIMITER).toBe(RATE_LIMIT_CHECK_SQL);
  });

  it('is loaded by Node tooling: the SQL modules import nothing but each other', () => {
    const files = [
      '../sql.ts',
      '../crud/bulkSql.ts',
      '../utils/cleanupJobsSql.ts',
      '../utils/operationMetricsSql.ts',
      '../utils/rateLimitSql.ts',
      '../../shared/idempotency/sql.ts',
      '../../shared/billing/webhookEventsSql.ts',
    ];
    for (const file of files) {
      const imports = source(file).match(/^import .* from '.*';$/gm) ?? [];
      for (const line of imports) expect(line).toMatch(/from '\.{1,2}\/[\w/]*[sS]ql\.js';$/);
    }
  });
});
