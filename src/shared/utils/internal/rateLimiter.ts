/**
 * @fileoverview Server-side rate limiting utilities
 * @description Rate limiting implementation for Firebase Functions and Vercel
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */

import type {
  ServerRateLimitConfig as RateLimitConfig,
  ServerRateLimitResult as RateLimitResult,
} from '@donotdev/core';
import { getErrorMessage } from '@donotdev/core/server';

import { logger } from '../../logger.js';

export type { RateLimitConfig, RateLimitResult };

interface RateLimitEntry {
  attempts: number;
  windowStart: number;
  blockUntil: number | null;
}

/**
 * Firestore, loaded on first use. `firebase-admin` is an optional peer:
 * Supabase deployments never load it.
 */
async function getFirestore() {
  const { getFirebaseAdminFirestore } =
    await import('@donotdev/firebase/server');
  return getFirebaseAdminFirestore();
}

/**
 * One attempt against a limit.
 *
 * @param entry - The stored count, undefined for a first attempt
 * @param config - The limit
 * @param now - The time of the attempt
 * @returns The answer, and the count to store (null while a block runs: nothing changes)
 */
function attempt(
  entry: RateLimitEntry | undefined,
  config: RateLimitConfig,
  now: number
): { result: RateLimitResult; next: RateLimitEntry | null } {
  if (entry?.blockUntil && now < entry.blockUntil) {
    return { result: blockedUntil(entry.blockUntil, now), next: null };
  }

  const current: RateLimitEntry =
    entry && now < entry.windowStart + config.windowMs
      ? entry
      : { attempts: 0, windowStart: now, blockUntil: null };

  if (current.attempts >= config.maxAttempts) {
    const blockUntil = now + config.blockDurationMs;
    return { result: blockedUntil(blockUntil, now), next: { ...current, blockUntil } };
  }

  const attempts = current.attempts + 1;
  return {
    result: {
      allowed: true,
      remaining: config.maxAttempts - attempts,
      resetAt: new Date(current.windowStart + config.windowMs),
      blockRemainingSeconds: null,
    },
    next: { ...current, attempts },
  };
}

function blockedUntil(blockUntil: number, now: number): RateLimitResult {
  return {
    allowed: false,
    remaining: 0,
    resetAt: new Date(blockUntil),
    blockRemainingSeconds: Math.ceil((blockUntil - now) / 1000),
  };
}

function logNewBlock(key: string, next: RateLimitEntry | null, result: RateLimitResult): void {
  if (!next || result.allowed) return;
  logger.warn('Rate limit exceeded', { key, attempts: next.attempts, blockUntil: result.resetAt });
}

const rateLimitStore = new Map<string, RateLimitEntry>();

/**
 * Check rate limit for a given key using in-memory storage: one process only, lost on restart.
 * A deployed function counts with {@link checkRateLimitWithFirestore}.
 *
 * @version 0.2.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
export async function checkRateLimit(
  key: string,
  config: RateLimitConfig
): Promise<RateLimitResult> {
  const { result, next } = attempt(rateLimitStore.get(key), config, Date.now());
  if (next) rateLimitStore.set(key, next);
  logNewBlock(key, next, result);
  return result;
}

/**
 * Check rate limit using Firestore: the count every instance of the function shares.
 * The read and the write are one transaction, so two concurrent calls cannot both take
 * the last attempt.
 *
 * **Fail behaviour:** fails closed. A count that cannot be read or written refuses the call
 * (`resetAt` null) and logs the error.
 *
 * @version 0.2.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
export async function checkRateLimitWithFirestore(
  key: string,
  config: RateLimitConfig
): Promise<RateLimitResult> {
  const db = await getFirestore();
  const rateLimitRef = db.collection('rateLimits').doc(key);

  try {
    const now = Date.now();
    const { result, next } = await db.runTransaction(async (tx) => {
      const doc = await tx.get(rateLimitRef);
      const outcome = attempt(doc.data() as RateLimitEntry | undefined, config, now);
      if (outcome.next) tx.set(rateLimitRef, { ...outcome.next, lastUpdated: now });
      return outcome;
    });
    logNewBlock(key, next, result);
    return result;
  } catch (error) {
    logger.error('Rate limit check failed', {
      key,
      error: getErrorMessage(error),
    });
    return {
      allowed: false,
      remaining: 0,
      resetAt: null,
      blockRemainingSeconds: null,
    };
  }
}

/**
 * Reset rate limit for a given key
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
export function resetRateLimit(key: string): void {
  rateLimitStore.delete(key);
  logger.info('Rate limit reset', { key });
}

/**
 * Reset rate limit in Firestore
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
export async function resetRateLimitInFirestore(key: string): Promise<void> {
  const db = await getFirestore();
  const rateLimitRef = db.collection('rateLimits').doc(key);

  try {
    await rateLimitRef.delete();
    logger.info('Rate limit reset (Firestore)', { key });
  } catch (error) {
    logger.error('Failed to reset rate limit', {
      key,
      error: getErrorMessage(error),
    });
  }
}

/**
 * Get rate limit status without consuming an attempt
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
export function getRateLimitStatus(
  key: string,
  config: RateLimitConfig
): RateLimitResult {
  const now = Date.now();
  const entry = rateLimitStore.get(key);

  if (!entry) {
    return {
      allowed: true,
      remaining: config.maxAttempts,
      resetAt: null,
      blockRemainingSeconds: null,
    };
  }

  if (entry.blockUntil && now < entry.blockUntil) {
    return {
      allowed: false,
      remaining: 0,
      resetAt: new Date(entry.blockUntil),
      blockRemainingSeconds: Math.ceil((entry.blockUntil - now) / 1000),
    };
  }

  if (now >= entry.windowStart + config.windowMs) {
    return {
      allowed: true,
      remaining: config.maxAttempts,
      resetAt: null,
      blockRemainingSeconds: null,
    };
  }

  return {
    allowed: entry.attempts < config.maxAttempts,
    remaining: Math.max(0, config.maxAttempts - entry.attempts),
    resetAt: new Date(entry.windowStart + config.windowMs),
    blockRemainingSeconds: null,
  };
}

/**
 * Default rate limit configurations for common operations
 */
export const DEFAULT_RATE_LIMITS = {
  checkout: {
    maxAttempts: 5,
    windowMs: 60 * 1000,
    blockDurationMs: 5 * 60 * 1000,
  },
  webhook: {
    maxAttempts: 100,
    windowMs: 60 * 1000,
    blockDurationMs: 60 * 1000,
  },
  auth: {
    maxAttempts: 10,
    windowMs: 60 * 1000,
    blockDurationMs: 5 * 60 * 1000,
  },
  api: {
    maxAttempts: 100,
    windowMs: 60 * 1000,
    blockDurationMs: 60 * 1000,
  },
} as const;
