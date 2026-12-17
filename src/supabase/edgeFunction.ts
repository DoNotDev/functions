// packages/functions/src/supabase/edgeFunction.ts

/**
 * @fileoverview Lightweight edge function wrapper
 * @description Handles CORS, auth, and response formatting for custom Supabase
 * Edge Functions that don't fit the typed createSupabaseHandler pattern.
 *
 * Use createSupabaseHandler for typed CRUD-style handlers with schema validation.
 * Use createEdgeFunction for multi-action functions, AI chat, webhooks, etc.
 *
 * @version 0.1.0
 * @since 0.6.0
 * @author AMBROISE PARK Consulting
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { decodeJwt } from 'jose';

import { getBearerToken } from '@donotdev/core/server';

import { getDenoEnv } from '../shared/denoEnv.js';
import { asCaller, verifyAccessToken } from './caller.js';

// =============================================================================
// Types
// =============================================================================

/**
 * Context passed to edge function handlers.
 *
 * @version 0.1.0
 * @since 0.6.0
 */
export interface EdgeFunctionContext {
  /** Authenticated user (null without a valid token) */
  user: { id: string; email?: string } | null;
  /**
   * A client acting as the user (`asCaller`: a minted token, the database's rules decide);
   * null without a valid token. Service privileges are a system module's: it imports
   * `createAdminClient` itself.
   */
  userClient: SupabaseClient | null;
  /** JSON response with CORS headers */
  json: (data: unknown, status?: number) => Response;
  /** JSON error response: { error: message } with CORS headers */
  error: (message: string, status?: number) => Response;
  /** Raw response with CORS headers (for structured payloads) */
  respond: (data: unknown, status: number) => Response;
}

/** Configuration options for edge function creation. */
export interface EdgeFunctionOptions {
  /** Require JWT auth - returns 401 if missing/invalid (default: true) */
  requireAuth?: boolean;
  /** Extra CORS allowed headers (e.g., 'stripe-signature', 'x-build-secret') */
  extraHeaders?: string[];
}

// =============================================================================
// Factory
// =============================================================================

/**
 * Create a Supabase Edge Function handler with CORS, optional auth, and response helpers.
 *
 * @example
 * ```typescript
 * // Auth required (default)
 * Deno.serve(createEdgeFunction(async (req, ctx) => {
 *   const body = await req.json();
 *   return ctx.json({ result: 'ok' });
 * }));
 *
 * // No auth (public endpoint)
 * Deno.serve(createEdgeFunction(async (req, ctx) => {
 *   return ctx.json({ public: true });
 * }, { requireAuth: false }));
 *
 * // Custom auth (webhook)
 * Deno.serve(createEdgeFunction(async (req, ctx) => {
 *   const sig = req.headers.get('stripe-signature');
 *   if (!sig) return ctx.error('Missing signature', 401);
 *   return ctx.json({ received: true });
 * }, { requireAuth: false, extraHeaders: ['stripe-signature'] }));
 * ```
 */
export function createEdgeFunction(
  handler: (req: Request, ctx: EdgeFunctionContext) => Promise<Response>,
  options?: EdgeFunctionOptions
): (req: Request) => Promise<Response> {
  const requireAuth = options?.requireAuth ?? true;
  const baseHeaders = 'authorization, content-type, x-client-info, apikey';
  const allowedHeaders = options?.extraHeaders?.length
    ? `${baseHeaders}, ${options.extraHeaders.join(', ')}`
    : baseHeaders;

  return async (req: Request): Promise<Response> => {
    const allowedOrigin = getEnv('ALLOWED_ORIGIN') || '*';

    // Response helpers (closed over allowedOrigin)
    const respond = (data: unknown, status: number) =>
      jsonResponse(data, status, allowedOrigin);
    const json = (data: unknown, status = 200) => respond(data, status);
    const error = (message: string, status = 400) =>
      respond({ error: message }, status);

    // CORS preflight
    if (req.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': allowedOrigin,
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
          'Access-Control-Allow-Headers': allowedHeaders,
        },
      });
    }

    // Method check
    if (req.method !== 'POST') {
      return error('Method not allowed', 405);
    }

    // Auth: the token checked locally against the project's keys (no call to Auth)
    let user: { id: string; email?: string } | null = null;
    let userClient: SupabaseClient | null = null;
    const jwt = getBearerToken(req.headers);
    if (jwt) {
      try {
        const session = await verifyAccessToken(jwt);
        if (session.caller.uid) {
          const email = decodeJwt(jwt).email; // verified above
          user = { id: session.caller.uid, ...(typeof email === 'string' ? { email } : {}) };
          userClient = asCaller(session);
        }
      } catch {
        // an invalid or expired token is no user
      }
    }

    if (requireAuth && !user) {
      return error('Unauthorized', 401);
    }

    const ctx: EdgeFunctionContext = {
      user,
      userClient,
      json,
      error,
      respond,
    };

    try {
      return await handler(req, ctx);
    } catch (e) {
      console.error('Edge function error:', e);
      return error('Internal error', 500);
    }
  };
}

// =============================================================================
// Helpers
// =============================================================================

function jsonResponse(
  data: unknown,
  status: number,
  allowedOrigin: string
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': allowedOrigin,
    },
  });
}

function getEnv(key: string): string {
  if (typeof globalThis !== 'undefined' && 'Deno' in globalThis) {
    return getDenoEnv()?.get(key) ?? '';
  }
  return typeof process !== 'undefined' ? (process.env[key] ?? '') : '';
}
