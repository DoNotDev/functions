// packages/functions/src/supabase/sql.ts

/**
 * @fileoverview The server SQL of the Supabase functions, composed
 * @description Subpath `@donotdev/functions/supabase/sql`: every SQL object the functions call
 * at runtime (idempotency, rate limits, operation metrics, webhook events, `crud_bulk`, the
 * cleanup cron jobs) as one current-state, re-runnable script. `dn deploy` / `dn uat` apply it
 * on every deploy, from the app's installed package, so the SQL always matches the functions
 * deployed with it (no app migration holds it). Loaded by Node tooling, not Deno: it imports
 * string constants only (no supabase-js, no Deno API).
 *
 * @version 0.1.0
 * @since 0.6.0
 * @author AMBROISE PARK Consulting
 */

import { CRUD_BULK_SQL } from './crud/bulkSql.js';
import { CLEANUP_JOBS_SQL } from './utils/cleanupJobsSql.js';
import { OPERATION_METRICS_SQL } from './utils/operationMetricsSql.js';
import { RATE_LIMIT_CHECK_SQL } from './utils/rateLimitSql.js';
import { IDEMPOTENCY_SQL } from '../shared/idempotency/sql.js';
import { WEBHOOK_EVENTS_SQL } from '../shared/billing/webhookEventsSql.js';

export {
  CLEANUP_JOBS_SQL,
  CRUD_BULK_SQL,
  IDEMPOTENCY_SQL,
  OPERATION_METRICS_SQL,
  RATE_LIMIT_CHECK_SQL,
  WEBHOOK_EVENTS_SQL,
};

/**
 * All the server SQL, in the order it runs: tables and their functions (each module creates its
 * table before its functions), then the cleanup cron jobs. Every statement is safe to run again
 * on a database that has it; the only table it drops is the first-shape `idempotency` (24 h
 * cache), see `IDEMPOTENCY_SQL`.
 *
 * @version 0.1.0
 * @since 0.6.0
 */
export const SUPABASE_SERVER_SQL = [
  IDEMPOTENCY_SQL,
  RATE_LIMIT_CHECK_SQL,
  OPERATION_METRICS_SQL,
  WEBHOOK_EVENTS_SQL,
  CRUD_BULK_SQL,
  CLEANUP_JOBS_SQL,
].join('\n');
