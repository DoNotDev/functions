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
  RequestHeaderReader,
  UserRole,
  SecurityContext,
} from '@donotdev/core/server';

import { getDenoEnv } from '../shared/denoEnv.js';
import { DoNotDevError, httpErrorOf } from '../shared/errorHandling.js';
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
  /**
   * The request's headers, read-only (e.g. `Idempotency-Key`, `Accept-Language`). Business logic
   * reads what the body cannot carry; auth is already settled by the handler.
   */
  headers: RequestHeaderReader;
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
      if (req.method === 'OPTIONS') return corsPreflight('POST, OPTIONS');
      const respond = (data: unknown, status: number) => jsonResponse(data, status);
      if (req.method !== 'POST') return respond({ error: 'Method not allowed' }, 405);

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

      const supabaseAdmin = createAdminClient();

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

      // Rate limiting: per account for a signed-in caller, per client IP (the guest limit) for a guest
      const limited = await rateLimitCaller(
        supabaseAdmin,
        operationName,
        caller,
        caller.kind === 'guest' && guests
          ? guests.rateLimit
          : (options?.rateLimit ??
              (DEFAULT_RATE_LIMITS as Record<string, RateLimitConfig>)[operationName] ??
              DEFAULT_RATE_LIMITS.api),
        security
      );
      if (limited) return limited;

      // Parse and validate request body (at most MAX_BODY_BYTES)
      const read = await readJsonBody(req);
      if (!read) return bodyTooLarge();
      const validationResult = v.safeParse(schema, read.body);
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
            createClient(getEnvOrThrow('SUPABASE_URL'), getEnvOrThrow('SUPABASE_ANON_KEY'), {
              auth: { autoRefreshToken: false, persistSession: false },
              ...(caller.kind === 'user' && token !== null
                ? { global: { headers: { Authorization: `Bearer ${token}` } } }
                : {}),
            }),
          headers: req.headers,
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
        headers.set('Access-Control-Allow-Origin', allowedOrigin());
        return new Response(result.body, {
          status: result.status,
          statusText: result.statusText,
          headers,
        });
      }

      return respond(result, 200);
    } catch (error) {
      // A DoNotDevError answers its code's status (ERROR_CODE_HTTP_STATUS) and `details.reason`
      if (error instanceof DoNotDevError) {
        const { status, body } = httpErrorOf(error);
        if (status >= 500) console.error(`[${operationName}] Error:`, error);
        return jsonResponse(body, status);
      }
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
      return jsonResponse({ error: message }, getErrorStatus(rawMessage));
    }
  };
}

// =============================================================================
// Helpers
// =============================================================================

/** Largest request body a handler reads (1 MB). */
export const MAX_BODY_BYTES = 1_048_576;

/** Request headers a browser may send cross-origin to a framework function. */
const CORS_ALLOWED_HEADERS = 'authorization, content-type, x-client-info, apikey, idempotency-key';

/**
 * An environment variable of the function (Deno, else Node), '' when unset.
 *
 * @param key - Variable name
 * @param defaultValue - Value when unset
 * @returns Its value
 *
 * @version 0.1.0
 * @since 0.5.0
 */
export function getEnv(key: string, defaultValue: string = ''): string {
  return ('Deno' in globalThis ? getDenoEnv()?.get(key) : process.env[key]) || defaultValue;
}

function getEnvOrThrow(key: string): string {
  const value = getEnv(key);
  if (!value) throw new Error(`Missing environment variable: ${key}`);
  return value;
}

/**
 * The CORS origin of every response: `ALLOWED_ORIGIN`, else `*`. The wildcard is the framework
 * default for pure-token-auth functions (no cookies); an app needing credentialed requests sets
 * `ALLOWED_ORIGIN` to its frontend origin.
 *
 * @returns The origin
 */
function allowedOrigin(): string {
  return getEnv('ALLOWED_ORIGIN', '*');
}

/**
 * The service-role client of a request, from `SUPABASE_URL` and `SUPABASE_SECRET_KEY` (legacy
 * `SUPABASE_SERVICE_ROLE_KEY`).
 *
 * @returns The admin client
 * @throws {Error} A variable is missing
 *
 * @version 0.1.0
 * @since 0.5.0
 */
export function createAdminClient(): SupabaseClient {
  const secretKey = getEnv('SUPABASE_SECRET_KEY') || getEnv('SUPABASE_SERVICE_ROLE_KEY');
  if (!secretKey)
    throw new Error(
      'Missing environment variable: SUPABASE_SECRET_KEY or SUPABASE_SERVICE_ROLE_KEY'
    );
  return createClient(getEnvOrThrow('SUPABASE_URL'), secretKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}

/**
 * The answer to a CORS preflight (`OPTIONS`).
 *
 * @param methods - Allowed methods (`'POST, OPTIONS'`)
 * @returns 204 with the CORS headers
 *
 * @version 0.1.0
 * @since 0.5.0
 */
export function corsPreflight(methods: string): Response {
  return new Response(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': allowedOrigin(),
      'Access-Control-Allow-Methods': methods,
      'Access-Control-Allow-Headers': CORS_ALLOWED_HEADERS,
    },
  });
}

/**
 * A JSON response with the CORS origin (`null` data: no body).
 *
 * @param data - Body
 * @param status - HTTP status
 * @param headers - Extra headers
 * @returns The response
 *
 * @version 0.1.0
 * @since 0.5.0
 */
export function jsonResponse(
  data: unknown,
  status: number,
  headers?: Readonly<Record<string, string>>
): Response {
  return new Response(data === null ? null : JSON.stringify(data), {
    status,
    headers: {
      ...headers,
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': allowedOrigin(),
    },
  });
}

/**
 * The 413 answer to a body over {@link MAX_BODY_BYTES}.
 *
 * @returns The response
 *
 * @version 0.1.0
 * @since 0.5.0
 */
export function bodyTooLarge(): Response {
  return jsonResponse(
    { error: `Request body too large. Maximum size: ${MAX_BODY_BYTES} bytes` },
    413
  );
}

/**
 * Reads a request's JSON body, at most {@link MAX_BODY_BYTES}: refused from `Content-Length`
 * when declared, else counted while streaming (a chunked body cannot pass the cap). A body that
 * is not JSON reads as `{}`.
 *
 * @param req - The request
 * @returns The parsed body, or null when it is too large
 *
 * @version 0.1.0
 * @since 0.5.0
 */
export async function readJsonBody(req: Request): Promise<{ body: unknown } | null> {
  const declared = Number(req.headers.get('content-length') ?? 0);
  if (declared > MAX_BODY_BYTES) return null;
  if (!req.body) return { body: {} };
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  try {
    return { body: JSON.parse(new TextDecoder().decode(bytes)) as unknown };
  } catch {
    return { body: {} };
  }
}

/**
 * Counts one call of `operation` for `caller` on the Postgres rate limiter (per account for a
 * user, per client IP for a guest). Off with `DISABLE_RATE_LIMITING=true`.
 *
 * @param supabaseAdmin - Service-role client
 * @param operation - The counter (`rateLimitKey(operation, caller)`)
 * @param caller - Who calls
 * @param limit - The limit
 * @param security - Audit of a refusal
 * @returns The 429 response when over the limit, else null
 *
 * @version 0.1.0
 * @since 0.5.0
 */
export async function rateLimitCaller(
  supabaseAdmin: SupabaseClient,
  operation: string,
  caller: RequestCaller,
  limit: RateLimitConfig,
  security?: SecurityContext
): Promise<Response | null> {
  if (getEnv('DISABLE_RATE_LIMITING') === 'true') return null;
  const result = await checkRateLimitWithPostgres(
    supabaseAdmin,
    rateLimitKey(operation, caller),
    limit
  );
  if (result.allowed) return null;
  security?.audit({
    type: 'rate_limit.exceeded',
    userId: caller.kind === 'user' ? caller.uid : GUEST_UID,
    ...(caller.kind === 'guest' ? { ip: caller.ip } : {}),
    metadata: { operation, remaining: 0 },
  });
  return jsonResponse(
    {
      error: `Rate limit exceeded. Try again in ${result.blockRemainingSeconds} seconds.`,
      code: 'rate-limit-exceeded',
    },
    429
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
