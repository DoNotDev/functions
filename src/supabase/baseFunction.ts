// packages/functions/src/supabase/baseFunction.ts

/**
 * @fileoverview Base Supabase Edge Function handler
 * @description Handles auth verification, request validation, and error responses
 * for Supabase Edge Functions. Mirrors the Firebase/Vercel base function pattern.
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import { createClient } from '@supabase/supabase-js';
import type { SupabaseClient } from '@supabase/supabase-js';
import * as v from 'valibot';

import {
  GUEST_UID,
  getBearerToken,
  getClientIp,
  hasRoleAccess,
  isUserAccessToken,
  rateLimitKey,
} from '@donotdev/core/server';
import type {
  RequestCaller,
  UserRole,
  SecurityContext,
} from '@donotdev/core/server';

import { recordOperationMetrics } from './utils/monitoring.js';
import {
  checkRateLimitWithPostgres,
  DEFAULT_RATE_LIMITS,
} from './utils/rateLimiter.js';
import type { RateLimitConfig } from './utils/rateLimiter.js';

// =============================================================================
// Types
// =============================================================================

/**
 * Context passed to Supabase Edge Function business logic
 *
 * @version 0.1.0
 * @since 0.5.0
 */
export interface SupabaseHandlerContext {
  /** Authenticated user ID (from JWT verification); `GUEST_UID` for a guest (`options.guests`) */
  uid: string;
  /** User role extracted from app_metadata.role; `'guest'` for a guest (`options.guests`) */
  userRole: UserRole;
  /** True when the caller has no user session (a guest, only with `options.guests`) */
  guest: boolean;
  /**
   * Who called: the signed-in account (`uid`), or a guest's client IP (`getClientIp`). Key a
   * per-caller counter with it (`rateLimitKey(operation, caller)`).
   */
  caller: RequestCaller;
  /** Supabase admin client (service role — full access) */
  supabaseAdmin: SupabaseClient;
  /**
   * A Supabase client with the caller's own access, so row-level security decides what it reads:
   * the caller's token for a signed-in caller, the project's anon key (`SUPABASE_ANON_KEY`) for a
   * guest. Created on call.
   */
  supabaseCaller: () => SupabaseClient;
}

/**
 * Options of {@link createSupabaseHandler}.
 *
 * @version 0.1.0
 * @since 0.5.0
 */
export interface SupabaseHandlerOptions {
  /**
   * Let callers with no user session in, as guests (needs `requiredRole` `'guest'`). A caller has
   * no user session when it sends no bearer token, or a bearer that is not a user access token
   * (`isUserAccessToken`: the project's anon or publishable key, what supabase-js sends when
   * nobody is signed in). A guest gets no account check, `uid` `GUEST_UID`, `userRole` `'guest'`,
   * and is rate-limited per client IP (`getClientIp`) with `rateLimit`. A user token is still
   * verified: an invalid or expired one is refused (401), never downgraded to a guest. Absent
   * (default): every caller needs a user session.
   */
  guests?: { rateLimit: RateLimitConfig };
  /**
   * Limit of a signed-in caller's calls, per account. Absent (default): the operation's entry of
   * `DEFAULT_RATE_LIMITS`, else its `api` limit.
   */
  rateLimit?: RateLimitConfig;
}

// =============================================================================
// Base Handler
// =============================================================================

/**
 * Create a Supabase Edge Function handler with built-in auth, validation, role checking, and error handling.
 *
 * @param operationName - Operation name for logging
 * @param schema - Valibot schema for request body validation
 * @param handler - Business logic function
 * @param requiredRole - Minimum role required (default: 'user'). `'guest'` alone still needs a
 *   user session (any role); with `options.guests` callers without one get in too
 * @param security - Security context (audit of rate-limit refusals)
 * @param options - Guest access (`guests`), a signed-in caller's limit (`rateLimit`); see
 *   {@link SupabaseHandlerOptions}
 * @returns A `(req: Request) => Promise<Response>` handler for Deno.serve
 * @throws {Error} At creation, when `options.guests` is set and `requiredRole` is not `'guest'`
 *
 * @example
 * ```typescript
 * import * as v from 'valibot';
 * import { createSupabaseHandler } from '@donotdev/functions/supabase';
 *
 * const schema = v.object({ userId: v.string() });
 *
 * export default createSupabaseHandler('delete-account', schema, async (data, ctx) => {
 *   await ctx.supabaseAdmin.auth.admin.deleteUser(data.userId);
 *   return { success: true };
 * }, 'admin');
 * ```
 *
 * @version 0.1.0
 * @since 0.5.0
 */
export function createSupabaseHandler<TReq, TRes>(
  operationName: string,
  schema: v.BaseSchema<unknown, TReq, v.BaseIssue<unknown>>,
  handler: (data: TReq, context: SupabaseHandlerContext) => Promise<TRes>,
  requiredRole: UserRole = 'user',
  security?: SecurityContext,
  options?: SupabaseHandlerOptions
): (req: Request) => Promise<Response> {
  const guests = options?.guests;
  if (guests && requiredRole !== 'guest') {
    throw new Error(
      `${operationName}: options.guests needs requiredRole 'guest' (got '${requiredRole}')`
    );
  }
  return async (req: Request): Promise<Response> => {
    try {
      // CORS preflight
      // C3: CORS origin is configurable via ALLOWED_ORIGIN env var.
      // Default '*' is acceptable for pure-token-auth edge functions where credentials
      // (cookies) are never used. Consumers that need credentialed requests must set
      // ALLOWED_ORIGIN to their specific frontend origin.
      //
      // Architecture decision — CORS wildcard (`*`) as framework default:
      // This is an intentional development-convenience default, not a security oversight.
      // Consumer apps override it by setting the ALLOWED_ORIGIN environment variable
      // (e.g. ALLOWED_ORIGIN=https://myapp.example) in their Supabase Edge Function config.
      // The framework documents this in the deployment guide.
      const allowedOrigin = getEnv('ALLOWED_ORIGIN', '*');
      // Local wrapper so all responses in this closure carry the correct origin
      const respond = (data: unknown, status: number) =>
        jsonResponse(data, status, allowedOrigin);

      if (req.method === 'OPTIONS') {
        return new Response(null, {
          status: 204,
          headers: {
            'Access-Control-Allow-Origin': allowedOrigin,
            'Access-Control-Allow-Methods': 'POST, OPTIONS',
            'Access-Control-Allow-Headers':
              'authorization, content-type, x-client-info, apikey',
          },
        });
      }

      // Method check
      if (req.method !== 'POST') {
        return respond({ error: 'Method not allowed' }, 405);
      }

      // Extract the auth token. With guests allowed, a caller with no user session (no bearer,
      // or the project's anon / publishable key) is a guest; a user token is always verified.
      const token = getBearerToken(req.headers);
      const guestCall =
        guests !== undefined && (token === null || !isUserAccessToken(token));
      if (!guestCall && token === null) {
        return respond(
          { error: 'Missing or invalid authorization header' },
          401
        );
      }

      // Create admin client
      const supabaseUrl = getEnvOrThrow('SUPABASE_URL');
      // Try new env var first, fall back to legacy name
      const secretKey =
        getEnv('SUPABASE_SECRET_KEY') || getEnv('SUPABASE_SERVICE_ROLE_KEY');
      if (!secretKey) {
        throw new Error(
          'Missing environment variable: SUPABASE_SECRET_KEY or SUPABASE_SERVICE_ROLE_KEY'
        );
      }
      const supabaseAdmin = createClient(supabaseUrl, secretKey, {
        auth: { autoRefreshToken: false, persistSession: false },
      });

      let caller: RequestCaller;
      let userRole: UserRole;
      if (guestCall || token === null) {
        // Guest (`guests` set; a missing token without it was refused above): keyed by client IP
        caller = { kind: 'guest', ip: getClientIp(req.headers) };
        userRole = 'guest';
      } else {
        // Verify JWT and extract user
        const {
          data: { user },
          error: authError,
        } = await supabaseAdmin.auth.getUser(token);
        if (authError || !user) {
          return respond({ error: 'Invalid or expired token' }, 401);
        }
        caller = { kind: 'user', uid: user.id };

        // Extract user role from app_metadata (Supabase stores custom claims here)
        const appMetadata = (user.app_metadata ?? {}) as Record<
          string,
          unknown
        >;
        userRole = (appMetadata.role as UserRole) || 'user';

        // Role-based access control ('guest': any signed-in role passes)
        if (
          requiredRole !== 'guest' &&
          !hasRoleAccess(userRole, requiredRole)
        ) {
          return respond(
            {
              error: `Access denied. Required role: ${requiredRole}, your role: ${userRole}`,
            },
            403
          );
        }
      }
      const uid = caller.kind === 'user' ? caller.uid : GUEST_UID;

      // Rate limiting (on by default, set DISABLE_RATE_LIMITING=true to opt out)
      const disableRateLimiting = getEnv('DISABLE_RATE_LIMITING') === 'true';
      if (!disableRateLimiting) {
        // Per account for a signed-in caller, per client IP (the guest limit) for a guest
        const rateLimitConfig: RateLimitConfig =
          caller.kind === 'guest' && guests
            ? guests.rateLimit
            : (options?.rateLimit ??
              (DEFAULT_RATE_LIMITS as Record<string, RateLimitConfig>)[
                operationName
              ] ??
              DEFAULT_RATE_LIMITS.api);

        const rateLimitResult = await checkRateLimitWithPostgres(
          supabaseAdmin,
          rateLimitKey(operationName, caller),
          rateLimitConfig
        );

        if (!rateLimitResult.allowed) {
          security?.audit({
            type: 'rate_limit.exceeded',
            userId: uid,
            ...(caller.kind === 'guest' ? { ip: caller.ip } : {}),
            metadata: { operation: operationName, remaining: 0 },
          });
          return respond(
            {
              error: `Rate limit exceeded. Try again in ${rateLimitResult.blockRemainingSeconds} seconds.`,
            },
            429
          );
        }
      }

      // G64: Reject oversized request bodies before parsing (1MB limit)
      const contentLength = req.headers.get('content-length');
      const MAX_BODY_SIZE = 1_048_576; // 1MB
      if (contentLength && parseInt(contentLength, 10) > MAX_BODY_SIZE) {
        return respond(
          {
            error: `Request body too large. Maximum size: ${MAX_BODY_SIZE} bytes`,
          },
          413
        );
      }

      // Parse and validate request body
      const body = await req.json().catch(() => ({}));
      const validationResult = v.safeParse(schema, body);
      if (!validationResult.success) {
        const issues = validationResult.issues.map((i) => i.message).join(', ');
        return respond({ error: `Validation failed: ${issues}` }, 400);
      }

      // Record metrics (only if enabled via ENABLE_METRICS env var)
      const enableMetrics = getEnv('ENABLE_METRICS') === 'true';
      const startTime = enableMetrics ? Date.now() : 0;

      // Execute business logic
      let result: TRes;
      let error: Error | null = null;
      try {
        result = await handler(validationResult.output, {
          uid,
          userRole,
          guest: caller.kind === 'guest',
          caller,
          supabaseAdmin,
          supabaseCaller: () =>
            createClient(supabaseUrl, getEnvOrThrow('SUPABASE_ANON_KEY'), {
              auth: { autoRefreshToken: false, persistSession: false },
              ...(caller.kind === 'user' && token !== null
                ? { global: { headers: { Authorization: `Bearer ${token}` } } }
                : {}),
            }),
        });
      } catch (handlerError) {
        error =
          handlerError instanceof Error
            ? handlerError
            : new Error(String(handlerError));
        throw handlerError;
      } finally {
        // Record metrics if enabled
        if (enableMetrics) {
          const durationMs = Date.now() - startTime;
          await recordOperationMetrics(supabaseAdmin, {
            operation: operationName,
            userId: uid,
            status: error ? 'failed' : 'success',
            durationMs,
            metadata: {
              requestId: req.headers.get('x-request-id') || undefined,
            },
            errorCode: error ? getErrorCode(error.message) : undefined,
            errorMessage: error ? error.message : undefined,
          });
        }
      }

      // Passthrough for streaming responses (e.g., AI SSE streams)
      if (result instanceof Response) {
        const headers = new Headers(result.headers);
        headers.set('Access-Control-Allow-Origin', allowedOrigin);
        return new Response(result.body, {
          status: result.status,
          statusText: result.statusText,
          headers,
        });
      }

      return respond(result, 200);
    } catch (error) {
      console.error(`[${operationName}] Error:`, error);
      const rawMessage =
        error instanceof Error ? error.message : 'Internal server error';
      const errorCode = getErrorCode(rawMessage);
      // Only pass through messages for known safe error codes.
      // All other/unknown errors get a generic message to prevent information leaks.
      const SAFE_ERROR_CODES = new Set([
        'rate-limit-exceeded',
        'not-found',
        'permission-denied',
        'invalid-argument',
        'already-exists',
      ]);
      const message = SAFE_ERROR_CODES.has(errorCode)
        ? rawMessage
        : 'Internal server error';
      const status = getErrorStatus(rawMessage);
      // allowedOrigin may not be set if error occurred before that line; fall back to '*'
      const origin = getEnv('ALLOWED_ORIGIN', '*');
      return jsonResponse({ error: message }, status, origin);
    }
  };
}

// =============================================================================
// Helpers
// =============================================================================

function jsonResponse(
  data: unknown,
  status: number,
  allowedOrigin = '*'
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': allowedOrigin,
    },
  });
}

function getEnvOrThrow(key: string): string {
  const value = (
    typeof Deno !== 'undefined' ? Deno.env.get(key) : process.env[key]
  ) as string | undefined;
  if (!value) throw new Error(`Missing environment variable: ${key}`);
  return value;
}

function getEnv(key: string, defaultValue: string = ''): string {
  return (
    ((typeof Deno !== 'undefined' ? Deno.env.get(key) : process.env[key]) as
      | string
      | undefined) || defaultValue
  );
}

function getErrorCode(message: string): string {
  if (message.includes('Rate limit')) return 'rate-limit-exceeded';
  if (message.includes('not found') || message.includes('No active'))
    return 'not-found';
  if (
    message.includes('permission') ||
    message.includes('denied') ||
    message.includes('Forbidden')
  )
    return 'permission-denied';
  if (
    message.includes('mismatch') ||
    message.includes('Invalid') ||
    message.includes('Missing')
  )
    return 'invalid-argument';
  if (message.includes('already-exists') || message.includes('Duplicate'))
    return 'already-exists';
  return 'internal';
}

function getErrorStatus(message: string): number {
  if (message.includes('Rate limit')) return 429;
  if (message.includes('not found') || message.includes('No active'))
    return 404;
  if (
    message.includes('permission') ||
    message.includes('denied') ||
    message.includes('Forbidden')
  )
    return 403;
  if (
    message.includes('mismatch') ||
    message.includes('Invalid') ||
    message.includes('Missing')
  )
    return 400;
  return 500;
}

// Deno global type declaration for env access
declare const Deno:
  | { env: { get(key: string): string | undefined } }
  | undefined;
