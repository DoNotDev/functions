// packages/functions/src/supabase/utils/rateLimiter.ts

/**
 * @fileoverview Rate limiting utilities for Supabase Edge Functions
 * @description Postgres-based rate limiting via an atomic PostgreSQL function (RPC).
 *
 * **Why RPC?**
 * The previous SELECT → UPDATE pattern had a TOCTOU race condition: two concurrent
 * requests could both read `attempts < maxAttempts`, both increment, and both be allowed —
 * effectively bypassing the rate limit under load. The PostgreSQL function executes as a
 * single atomic transaction, eliminating the race.
 *
 * **Required SQL:**
 * `RATE_LIMIT_CHECK_SQL` (`./rateLimitSql.ts`). `dn deploy` applies it from the installed
 * package; there is no migration to write.
 *
 * **Fail behaviour:**
 * On RPC error or unexpected failure, this function FAILS CLOSED (blocks the request).
 * A broken rate limiter must not silently allow unlimited access to protected resources.
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import type {
  ServerRateLimitConfig as RateLimitConfig,
  ServerRateLimitResult as RateLimitResult,
} from '@donotdev/core';

export type { RateLimitConfig, RateLimitResult };

export { RATE_LIMIT_CHECK_SQL } from './rateLimitSql.js';

/**
 * Default rate limits (same as Firebase equivalent).
 */
export const DEFAULT_RATE_LIMITS: Record<string, RateLimitConfig> = {
  api: {
    maxAttempts: 100,
    windowMs: 60 * 1000, // 1 minute
    blockDurationMs: 5 * 60 * 1000, // 5 minutes
  },
  create: {
    maxAttempts: 20,
    windowMs: 60 * 1000,
    blockDurationMs: 5 * 60 * 1000,
  },
  update: {
    maxAttempts: 30,
    windowMs: 60 * 1000,
    blockDurationMs: 5 * 60 * 1000,
  },
  delete: {
    maxAttempts: 10,
    windowMs: 60 * 1000,
    blockDurationMs: 10 * 60 * 1000,
  },
  read: {
    maxAttempts: 200,
    windowMs: 60 * 1000,
    blockDurationMs: 5 * 60 * 1000,
  },
};

/** Shape returned by the `rate_limit_check` PostgreSQL function. */
interface RpcResult {
  allowed: boolean;
  remaining: number;
  reset_at_epoch_ms: number;
  block_remaining_seconds: number | null;
}

/**
 * Atomically check and increment a rate limit counter using the `rate_limit_check`
 * PostgreSQL function. Requires `RATE_LIMIT_CHECK_SQL`, which `dn deploy` applies.
 *
 * **Fail behaviour:** FAILS CLOSED on any error — a broken rate limiter must not
 * allow unlimited access. Log the error and alert your team; do not suppress it.
 *
 * @param supabaseAdmin - Supabase admin client (service role key — never expose to clients)
 * @param key           - Rate limit key, e.g. `"create_userId"` or `"api_ip"`
 * @param config        - Rate limit configuration
 */
export async function checkRateLimitWithPostgres(
  supabaseAdmin: SupabaseClient,
  key: string,
  config: RateLimitConfig
): Promise<RateLimitResult> {
  const now = Date.now();

  /** Fail-closed response — blocks the caller on any infrastructure error. */
  const failClosed = (): RateLimitResult => ({
    allowed: false,
    remaining: 0,
    resetAt: new Date(now + config.windowMs),
    blockRemainingSeconds: Math.ceil(config.windowMs / 1000),
  });

  try {
    const { data, error } = await supabaseAdmin.rpc('rate_limit_check', {
      p_key: key,
      p_max_attempts: config.maxAttempts,
      p_window_ms: config.windowMs,
      p_block_duration_ms: config.blockDurationMs,
    });

    if (error) {
      // G70: Distinguish missing function from network/other errors for clearer diagnostics
      const isNotFound =
        error.code === '42883' ||
        (error.message?.includes('function') &&
          error.message?.includes('does not exist'));
      if (isNotFound) {
        console.error(
          '[rateLimit] rate_limit_check function not found. ' +
            'Run dn deploy: it applies the framework server SQL (RATE_LIMIT_CHECK_SQL).',
          error.message
        );
      } else {
        console.error(
          '[rateLimit] rate_limit_check RPC failed (network/runtime error):',
          error.message,
          error.code
        );
      }
      return failClosed();
    }

    const result = data as RpcResult;
    return {
      allowed: result.allowed,
      remaining: result.remaining,
      resetAt: new Date(result.reset_at_epoch_ms),
      blockRemainingSeconds: result.block_remaining_seconds,
    };
  } catch (error) {
    console.error(
      '[rateLimit] Unexpected error in checkRateLimitWithPostgres:',
      error
    );
    return failClosed();
  }
}

/**
 * Whether a key is blocked right now (its `rate_limits` row has a `block_until` in the future),
 * without counting a call: read before an operation that only counts some outcomes (e.g. the
 * AI router's abuse and gibberish counters, `createAIFunction`). No row: not blocked.
 *
 * **Fail behaviour:** throws on a read error (fail loud: the caller's request fails and can be
 * retried), never reports a block it could not read.
 *
 * @param supabaseAdmin - Supabase admin client (service role key — never expose to clients)
 * @param key           - Rate limit key, e.g. `rateLimitKey('ai-abuse', caller)`
 * @returns True while the key is blocked
 * @throws {Error} The `rate_limits` read failed
 *
 * @version 0.1.0
 * @since 0.3.9
 */
export async function isRateLimitBlocked(
  supabaseAdmin: SupabaseClient,
  key: string
): Promise<boolean> {
  const { data, error } = await supabaseAdmin
    .from('rate_limits')
    .select('block_until')
    .eq('key', key)
    .maybeSingle();
  if (error) {
    throw new Error(`[rateLimit] reading the block of "${key}" failed: ${error.message}`);
  }
  const until = (data as { block_until: string | null } | null)?.block_until;
  return typeof until === 'string' && Date.parse(until) > Date.now();
}
