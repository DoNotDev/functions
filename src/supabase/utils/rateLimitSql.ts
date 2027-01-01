/**
 * @fileoverview Rate limit SQL (Supabase)
 * @description The SQL of `checkRateLimitWithPostgres` (`rateLimiter.ts`), alone in a module that imports nothing, so Node tooling loads it (`@donotdev/functions/supabase/sql`).
 *
 * @version 0.1.0
 * @since 0.6.0
 * @author AMBROISE PARK Consulting
 */

/**
 * SQL required by `checkRateLimitWithPostgres`: the `rate_limits` table (RLS on, no policy: only
 * service_role reads it) and the atomic `rate_limit_check` function (`INSERT ... ON CONFLICT DO
 * UPDATE`, one statement: no SELECT then UPDATE race), SECURITY DEFINER with an empty
 * `search_path`, EXECUTE for service_role only. Without it the limiter fails closed and every
 * Edge Function call answers 429. Re-runnable; `dn deploy` applies it.
 *
 * @version 0.2.0
 * @since 0.5.0
 */
export const RATE_LIMIT_CHECK_SQL = `
CREATE TABLE IF NOT EXISTS public.rate_limits (
  key TEXT PRIMARY KEY,                    -- Format: "{operation}_{identifier}" (e.g., "create_apartment_uid_123")
  attempts INTEGER NOT NULL DEFAULT 1,
  window_start TIMESTAMPTZ NOT NULL DEFAULT now(),
  block_until TIMESTAMPTZ,                 -- NULL if not blocked
  last_updated TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Only service_role accesses this table; lock out anon/authenticated keys
ALTER TABLE public.rate_limits ENABLE ROW LEVEL SECURITY;

-- Indexes for efficient lookups and cleanup
CREATE INDEX IF NOT EXISTS idx_rate_limits_window ON public.rate_limits(window_start);
CREATE INDEX IF NOT EXISTS idx_rate_limits_block ON public.rate_limits(block_until) WHERE block_until IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_rate_limits_updated ON public.rate_limits(last_updated);

-- Comments
COMMENT ON TABLE public.rate_limits IS 'Tracks API call rates per operation and identifier (user ID or IP)';
COMMENT ON COLUMN public.rate_limits.key IS 'Composite key: {operation}_{identifier_type}_{identifier_value}';
COMMENT ON COLUMN public.rate_limits.block_until IS 'Timestamp when rate limit block expires (NULL if not blocked)';

CREATE OR REPLACE FUNCTION public.rate_limit_check(
  p_key               TEXT,
  p_max_attempts      INT,
  p_window_ms         BIGINT,
  p_block_duration_ms BIGINT
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_now             TIMESTAMPTZ := clock_timestamp();
  v_window_interval INTERVAL    := (p_window_ms || ' milliseconds')::INTERVAL;
  v_block_interval  INTERVAL    := (p_block_duration_ms || ' milliseconds')::INTERVAL;
  v_row             public.rate_limits%ROWTYPE;
BEGIN
  -- Single atomic upsert: INSERT on first call, conditional UPDATE thereafter (no SELECT → UPDATE race).
  INSERT INTO public.rate_limits (key, attempts, window_start, block_until, last_updated)
  VALUES (p_key, 1, v_now, NULL, v_now)
  ON CONFLICT (key) DO UPDATE SET
    window_start = CASE
      -- Currently blocked: the window stays, so the block lasts as long as it says
      WHEN rate_limits.block_until IS NOT NULL AND v_now < rate_limits.block_until
        THEN rate_limits.window_start
      -- Block over: a fresh window, else the next call would be blocked again
      WHEN rate_limits.block_until IS NOT NULL THEN v_now
      WHEN rate_limits.window_start + v_window_interval <= v_now THEN v_now
      ELSE rate_limits.window_start
    END,
    attempts = CASE
      -- Currently blocked: do not increment (the request is rejected below)
      WHEN rate_limits.block_until IS NOT NULL AND v_now < rate_limits.block_until
        THEN rate_limits.attempts
      -- Block over or window expired: reset the counter
      WHEN rate_limits.block_until IS NOT NULL OR rate_limits.window_start + v_window_interval <= v_now
        THEN 1
      -- Within the window: increment
      ELSE rate_limits.attempts + 1
    END,
    block_until = CASE
      -- Keep an existing block
      WHEN rate_limits.block_until IS NOT NULL AND v_now < rate_limits.block_until
        THEN rate_limits.block_until
      -- Window just reset: no block
      WHEN rate_limits.block_until IS NOT NULL OR rate_limits.window_start + v_window_interval <= v_now
        THEN NULL
      -- Threshold just exceeded: block
      WHEN rate_limits.attempts + 1 > p_max_attempts
        THEN v_now + v_block_interval
      ELSE NULL
    END,
    last_updated = v_now
  RETURNING * INTO v_row;

  IF v_row.block_until IS NOT NULL AND v_now < v_row.block_until THEN
    RETURN jsonb_build_object(
      'allowed',                 false,
      'remaining',               0,
      'reset_at_epoch_ms',       EXTRACT(EPOCH FROM v_row.block_until)::BIGINT * 1000,
      'block_remaining_seconds', CEIL(EXTRACT(EPOCH FROM (v_row.block_until - v_now)))::INT
    );
  END IF;

  RETURN jsonb_build_object(
    'allowed',                 true,
    'remaining',               GREATEST(0, p_max_attempts - v_row.attempts),
    'reset_at_epoch_ms',       EXTRACT(EPOCH FROM (v_row.window_start + v_window_interval))::BIGINT * 1000,
    'block_remaining_seconds', NULL
  );
END;
$$;

REVOKE ALL ON FUNCTION public.rate_limit_check(TEXT, INT, BIGINT, BIGINT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rate_limit_check(TEXT, INT, BIGINT, BIGINT) TO service_role;
`;
