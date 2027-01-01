/**
 * @fileoverview Base Firebase function that handles all common concerns
 * @description Rate limiting, monitoring, authentication, validation - all in one place
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */

import { logger } from 'firebase-functions/v2';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import type {
  CallableRequest,
  CallableOptions,
  FunctionsErrorCode,
} from 'firebase-functions/v2/https';
import * as v from 'valibot';

import type { SecurityContext } from '@donotdev/core';
import {
  guestCaller,
  hasRoleAccess,
  USER_ROLES,
} from '@donotdev/core/server';
import type { Caller, ErrorCode, UserRole } from '@donotdev/core/server';

import { handleError, DoNotDevError } from '../shared/errorHandling.js';
import { assertAuthenticated } from '../shared/utils/internal/auth.js';
import { effectiveTier, getUserRole } from '../shared/utils.js';

let checkRateLimitWithFirestore:
  | typeof import('../shared/utils/internal/rateLimiter.js').checkRateLimitWithFirestore
  | null = null;
let DEFAULT_RATE_LIMITS:
  | typeof import('../shared/utils/internal/rateLimiter.js').DEFAULT_RATE_LIMITS
  | null = null;
let recordPaymentMetrics:
  | typeof import('../shared/utils/internal/monitoring.js').recordPaymentMetrics
  | null = null;

async function loadRateLimiter() {
  if (!checkRateLimitWithFirestore) {
    const mod = await import('../shared/utils/internal/rateLimiter.js');
    checkRateLimitWithFirestore = mod.checkRateLimitWithFirestore;
    DEFAULT_RATE_LIMITS = mod.DEFAULT_RATE_LIMITS;
  }
  return { checkRateLimitWithFirestore, DEFAULT_RATE_LIMITS };
}

async function loadMonitoring() {
  if (!recordPaymentMetrics) {
    const mod = await import('../shared/utils/internal/monitoring.js');
    recordPaymentMetrics = mod.recordPaymentMetrics;
  }
  return recordPaymentMetrics;
}

/**
 * Extract client IP from Firebase callable request.
 *
 * **Architecture decision — X-Forwarded-For rightmost IP extraction:**
 *
 * C6/W12: X-Forwarded-For is a comma-separated list where each proxy appends
 * the IP it received the request from. The leftmost entry is client-supplied
 * and trivially spoofable. The rightmost entry is appended by the first
 * trusted reverse proxy and is the last untrusted IP.
 *
 * In Firebase Hosting / Cloud Run, the last proxy is Google's load balancer
 * which sets X-Forwarded-For. The rightmost (last) IP is the true external
 * client IP in this trusted-infrastructure context. This is correct for the
 * single-proxy-depth that Google's LB provides.
 *
 * Consumers deploying behind additional reverse proxies (e.g. Cloudflare in
 * front of Firebase) should configure `trustedProxyDepth` so the framework
 * skips the appropriate number of rightmost entries.
 *
 * Rate-limiting falls back to the socket IP if the header is absent.
 */
function getClientIp(request: CallableRequest<unknown>): string {
  const forwardedFor = request.rawRequest.headers['x-forwarded-for'];
  if (forwardedFor) {
    const raw = Array.isArray(forwardedFor)
      ? forwardedFor.join(',')
      : forwardedFor;
    const ips = raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (ips.length > 0) {
      return ips[ips.length - 1]!;
    }
  }

  const rawIp =
    request.rawRequest.ip || request.rawRequest.socket?.remoteAddress;
  return rawIp || 'unknown';
}

/**
 * The core {@link Caller} of a Firebase callable: its ID token's role (`getUserRole`) and
 * effective tier (the `subscription` custom claim while active and not past its end,
 * `effectiveTier`); no tenant memberships (tenant rules refuse it: Firebase refuses such
 * entities at deploy, `unenforceable`). No auth: a guest.
 *
 * @param auth - The callable's `request.auth`
 * @param now - The time of the check (effective tier)
 * @returns The caller
 *
 * @version 0.1.0
 * @since 0.6.0
 */
export function callerOfAuth(
  auth: { uid?: string; token?: Record<string, unknown> } | null | undefined,
  now: Date = new Date()
): Caller {
  if (!auth?.uid) return guestCaller();
  return {
    uid: auth.uid,
    role: getUserRole(auth),
    tier: effectiveTier(auth.token?.subscription, now),
    memberships: [],
  };
}

/**
 * Base Firebase function that handles all common concerns
 * Users just provide their business logic
 *
 * Rate limiting and metrics are enabled by default.
 * Set `DISABLE_RATE_LIMITING=true` or `DISABLE_METRICS=true` to opt out.
 *
 * @param config - Firebase function config (region, memory, etc.)
 * @param schema - Valibot schema for request validation
 * @param operation - Operation name for logging/metrics
 * @param businessLogic - The actual business logic to execute: `uid` (`'guest'` without
 *   auth), `userRole`, `caller` (the core caller of the access rules, {@link callerOfAuth})
 * @param requiredRole - Minimum role required (default: 'user' for backwards compatibility)
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
export function createBaseFunction<TRequest, TResponse>(
  config: CallableOptions,
  schema: v.BaseSchema<unknown, TRequest, v.BaseIssue<unknown>>,
  operation: string,
  businessLogic: (
    data: TRequest,
    context: {
      uid: string;
      userRole: UserRole;
      caller: Caller;
      request: CallableRequest<TRequest>;
    }
  ) => Promise<TResponse>,
  requiredRole: UserRole = 'user',
  security?: SecurityContext
) {
  if (!schema) {
    const error = new Error(
      `Schema is undefined for ${operation}. Ensure the schema is properly imported and exported.`
    );
    logger.error(
      `[createBaseFunction] Schema validation failed at creation time`,
      {
        operation,
        schemaType: typeof schema,
        schemaValue: schema,
        schemaConstructor: (schema as object | null | undefined)?.constructor
          ?.name,
      }
    );
    throw error;
  }

  if (typeof schema !== 'object' || schema === null) {
    const error = new Error(
      `Invalid schema type for ${operation}. Expected Valibot schema object, got ${typeof schema}.`
    );
    logger.error(`[createBaseFunction] Invalid schema type`, {
      operation,
      schemaType: typeof schema,
      schemaValue: schema,
    });
    throw error;
  }

  return onCall<TRequest>(
    config,
    async (request: CallableRequest<TRequest>) => {
      try {
        logger.info(`[${operation}] Request received`, {
          hasAuth: !!request.auth,
          userId: request.auth?.uid || 'anonymous',
          hasData: request.data !== undefined && request.data !== null,
          dataKeys: request.data ? Object.keys(request.data) : [],
        });

        if (!request.app) {
          logger.warn(`[AppCheck] Missing token for ${operation}`, {
            hasAuth: !!request.auth,
            userId: request.auth?.uid || 'anonymous',
          });
        }

        if (!schema) {
          logger.error(
            `[${operation}] Schema became undefined at runtime (this should not happen)`,
            {
              operation,
              schemaType: typeof schema,
            }
          );
          throw new Error(
            `Schema is undefined for ${operation} - this indicates a bundling/import issue`
          );
        }

        const requestData = request.data ?? {};

        let validatedData: TRequest;
        try {
          validatedData = v.parse(schema, requestData);
        } catch (parseError) {
          logger.error(`Schema validation failed for ${operation}`, {
            fields: v.isValiError(parseError)
              ? parseError.issues.map((issue) => v.getDotPath(issue) ?? issue.type)
              : [],
          });
          throw parseError;
        }

        const userRole = getUserRole(request.auth);
        let uid: string;

        const isGuestAllowed = hasRoleAccess(USER_ROLES.GUEST, requiredRole);
        if (isGuestAllowed) {
          uid = request.auth?.uid || 'guest';
        } else {
          uid = assertAuthenticated(request.auth?.uid);

          if (!hasRoleAccess(userRole, requiredRole)) {
            logger.warn(`Insufficient role for ${operation}`, {
              userId: uid,
              userRole,
              requiredRole,
            });
            throw new DoNotDevError(
              `Access denied. Required role: ${requiredRole}, your role: ${userRole}`,
              'permission-denied'
            );
          }
        }

        if (process.env.DISABLE_RATE_LIMITING !== 'true') {
          const {
            checkRateLimitWithFirestore: checkLimit,
            DEFAULT_RATE_LIMITS: limits,
          } = await loadRateLimiter();

          const rateLimitIdentifier =
            isGuestAllowed && uid === 'guest'
              ? `ip_${getClientIp(request)}`
              : `uid_${uid}`;
          const rateLimitKey = `${operation}_${rateLimitIdentifier}`;
          const rateLimitConfig = Object.hasOwn(limits!, operation)
            ? limits![operation as keyof typeof limits]
            : limits!.api;
          const rateLimitResult = await checkLimit!(
            rateLimitKey,
            rateLimitConfig
          );

          if (!rateLimitResult.allowed) {
            logger.warn(`Rate limit exceeded for ${operation}`, {
              identifier: rateLimitIdentifier,
              remaining: rateLimitResult.remaining,
              resetAt: rateLimitResult.resetAt,
            });
            security?.audit({
              type: 'rate_limit.exceeded',
              userId: uid,
              metadata: { operation, remaining: 0 },
            });
            throw new DoNotDevError(
              `Rate limit exceeded. Try again in ${rateLimitResult.blockRemainingSeconds} seconds.`,
              'rate-limit-exceeded'
            );
          }
        }

        const result = await businessLogic(validatedData, {
          uid,
          userRole,
          caller: callerOfAuth(request.auth),
          request,
        });

        if (process.env.ENABLE_METRICS === 'true') {
          const recordMetrics = await loadMonitoring();
          await recordMetrics!({
            operation,
            userId: uid,
            status: 'success',
            timestamp: new Date().toISOString(),
            metadata: {
              requestId:
                request.rawRequest.headers['x-request-id'] || 'unknown',
            },
          });
        }

        return result;
      } catch (error) {
        if (process.env.ENABLE_METRICS === 'true') {
          const recordMetrics = await loadMonitoring();
          await recordMetrics!({
            operation,
            userId: request.auth?.uid || 'anonymous',
            status: 'failed' as const,
            timestamp: new Date().toISOString(),
            metadata: {
              error: error instanceof Error ? error.message : 'Unknown error',
              requestId:
                request.rawRequest.headers['x-request-id'] || 'unknown',
            },
          });
        }

        try {
          handleError(error);
        } catch (classified) {
          if (classified instanceof DoNotDevError)
            throw toHttpsError(classified);
          throw classified;
        }
      }
    }
  );
}

/** Framework error codes Firebase has no name for, as its nearest `FunctionsErrorCode`. */
const FIREBASE_CODE: Partial<Record<ErrorCode, FunctionsErrorCode>> = {
  'validation-failed': 'invalid-argument',
  'rate-limit-exceeded': 'resource-exhausted',
  conflict: 'failed-precondition',
  timeout: 'deadline-exceeded',
  DELETE_ACCOUNT_REQUIRES_SERVER: 'unimplemented',
};

/**
 * The Firebase callable error of a `DoNotDevError`: its code (or the nearest Firebase one), its
 * message, its details (e.g. `reason`, an idempotency code).
 *
 * @param error - The classified error
 * @returns The `HttpsError` to throw
 *
 * @version 0.1.0
 * @since 0.5.0
 */
function toHttpsError(error: DoNotDevError): HttpsError {
  return new HttpsError(
    // why: every other ErrorCode is also a FunctionsErrorCode
    FIREBASE_CODE[error.code] ?? (error.code as FunctionsErrorCode),
    error.message,
    error.details
  );
}
