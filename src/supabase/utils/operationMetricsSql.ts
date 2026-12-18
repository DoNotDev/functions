// packages/functions/src/supabase/utils/operationMetricsSql.ts

/**
 * @fileoverview Operation metrics SQL (Supabase)
 * @description The table of `recordOperationMetrics` (`monitoring.ts`), alone in a module that imports nothing, so Node tooling loads it (`@donotdev/functions/supabase/sql`).
 *
 * @version 0.1.0
 * @since 0.6.0
 * @author AMBROISE PARK Consulting
 */

/**
 * SQL required by `recordOperationMetrics` and the metrics queries: the `operation_metrics`
 * table (RLS on, no policy: only service_role reads it). Re-runnable; `dn deploy` applies it.
 *
 * @version 0.1.0
 * @since 0.6.0
 */
export const OPERATION_METRICS_SQL = `
CREATE TABLE IF NOT EXISTS operation_metrics (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  operation TEXT NOT NULL,                  -- e.g., 'create_apartment', 'get_user'
  user_id TEXT,                             -- NULL for guest operations
  status TEXT NOT NULL,                     -- 'success', 'failed', 'pending'
  duration_ms INTEGER,                      -- Operation duration in milliseconds
  timestamp TIMESTAMPTZ NOT NULL DEFAULT now(),
  metadata JSONB,                           -- Additional context (request ID, etc.)
  error_code TEXT,                          -- If status = 'failed'
  error_message TEXT                        -- If status = 'failed'
);

-- Only service_role accesses this table; lock out anon/authenticated keys
ALTER TABLE operation_metrics ENABLE ROW LEVEL SECURITY;

-- Indexes for efficient queries
CREATE INDEX IF NOT EXISTS idx_metrics_operation ON operation_metrics(operation, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_metrics_user ON operation_metrics(user_id, timestamp DESC) WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_metrics_status ON operation_metrics(status, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_metrics_timestamp ON operation_metrics(timestamp DESC);

-- Comments
COMMENT ON TABLE operation_metrics IS 'Tracks operation metrics for monitoring and analytics';
COMMENT ON COLUMN operation_metrics.operation IS 'Operation name (e.g., create_apartment, get_user)';
COMMENT ON COLUMN operation_metrics.duration_ms IS 'Operation duration in milliseconds';
COMMENT ON COLUMN operation_metrics.metadata IS 'Additional context as JSON (request ID, etc.)';
`;
