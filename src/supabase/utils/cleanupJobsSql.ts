// packages/functions/src/supabase/utils/cleanupJobsSql.ts

/**
 * @fileoverview Cleanup cron jobs SQL (Supabase)
 * @description The pg_cron jobs that purge the tables of the framework functions, alone in a module that imports nothing, so Node tooling loads it (`@donotdev/functions/supabase/sql`).
 *
 * @version 0.1.0
 * @since 0.6.0
 * @author AMBROISE PARK Consulting
 */

/**
 * pg_cron jobs purging `idempotency` (daily 2 AM UTC, past `expires_at`), `rate_limits` (3 AM,
 * windows older than 7 days) and `operation_metrics` (4 AM, older than 90 days). The
 * `cleanup-webhook-events` job (5 AM) is part of `WEBHOOK_EVENTS_SQL`. `cron.schedule` by job
 * name replaces the job: re-runnable; `dn deploy` applies it.
 *
 * @version 0.1.0
 * @since 0.6.0
 */
export const CLEANUP_JOBS_SQL = `
CREATE EXTENSION IF NOT EXISTS pg_cron;

SELECT cron.schedule(
  'cleanup-idempotency',
  '0 2 * * *',
  $$DELETE FROM public.idempotency WHERE expires_at < now()$$
);

SELECT cron.schedule(
  'cleanup-rate-limits',
  '0 3 * * *',
  $$DELETE FROM public.rate_limits WHERE window_start + interval '7 days' < now()$$
);

SELECT cron.schedule(
  'cleanup-operation-metrics',
  '0 4 * * *',
  $$DELETE FROM public.operation_metrics WHERE timestamp < now() - interval '90 days'$$
);
`;
