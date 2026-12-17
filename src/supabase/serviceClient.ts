// packages/functions/src/supabase/serviceClient.ts

/**
 * @fileoverview The service-role Supabase client, for named system modules only
 * @description Every request a user, a guest, a visitor or an AI task makes runs as its caller
 * (`asCaller`, ./caller.ts): the database enforces the entity's rules. The service role bypasses
 * them, so only the system modules of {@link SERVICE_CLIENT_MODULES} create it; a test
 * (`__tests__/serviceClient.test.ts`) fails when any other framework module imports this file.
 * An app's own system module (a webhook, a scheduled job) imports it explicitly.
 *
 * @version 0.2.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import { createClient } from '@supabase/supabase-js';
import type { SupabaseClient } from '@supabase/supabase-js';

import { getDenoEnv } from '../shared/denoEnv.js';

/**
 * The framework modules allowed to create the service-role client (paths from
 * `packages/functions/src`), and why. The SSOT of the allowlist test.
 *
 * @version 0.1.0
 * @since 0.6.0
 */
export const SERVICE_CLIENT_MODULES: Readonly<Record<string, string>> = {
  'supabase/index.ts': 'package entry: exports the factory to the app system modules',
  'supabase/baseFunction.ts': 'request gate: rate-limit and metrics counters, never handed to a handler',
  'supabase/utils/idempotency.ts': 'idempotency keys',
  'supabase/auth/databaseRole.ts': 'acting as a user who has no session (approved AI tasks, MCP agents)',
  'supabase/auth/setCustomClaims.ts': 'claims admin',
  'supabase/auth/removeCustomClaims.ts': 'claims admin',
  'supabase/auth/getCustomClaims.ts': 'claims admin',
  'supabase/auth/getUserAuthStatus.ts': 'claims admin',
  'supabase/auth/listAuthUsers.ts': 'claims admin',
  'supabase/auth/deleteAccount.ts': 'claims admin',
  'supabase/billing/stripeWebhook.ts': 'billing webhooks',
  'supabase/billing/createCheckoutSession.ts': 'billing: subscription claims',
  'supabase/billing/cancelSubscription.ts': 'billing: subscription claims',
  'supabase/billing/changePlan.ts': 'billing: subscription claims',
  'supabase/billing/createCustomerPortal.ts': 'billing: subscription claims',
  'supabase/billing/refreshSubscriptionStatus.ts': 'billing: subscription claims',
  'supabase/oauth/exchangeToken.ts': 'OAuth token store',
  'supabase/oauth/refreshToken.ts': 'OAuth token store',
  'supabase/oauth/getConnections.ts': 'OAuth token store',
  'supabase/oauth/disconnect.ts': 'OAuth token store',
  'supabase/ai/createAIFunction.ts': 'AI conversation store (ai_* system tables) and AI counters',
  'vercel/supabaseAdmin.ts': 'the Vercel twin of this factory (lazy import)',
  'vercel/baseFunction.ts': 'request gate: rate-limit counter',
  'vercel/api/billing/backend.ts': 'billing: subscription claims',
};

/**
 * An environment variable of the function (Deno, else Node), '' when unset.
 *
 * @param key - Variable name
 * @returns Its value
 */
function env(key: string): string {
  return ('Deno' in globalThis ? getDenoEnv()?.get(key) : process.env[key]) || '';
}

/** The project's secret key (`SUPABASE_SECRET_KEY`, legacy `SUPABASE_SERVICE_ROLE_KEY`), '' when unset. */
function secretKeyOf(): string {
  return env('SUPABASE_SECRET_KEY') || env('SUPABASE_SERVICE_ROLE_KEY');
}

/**
 * Whether a bearer token is the project's secret key: how a scheduled job (pg_cron
 * `net.http_post`) authenticates to a system function. Compared in constant time.
 *
 * @param token - The bearer token (null: none)
 * @returns True for the secret key
 *
 * @version 0.1.0
 * @since 0.6.0
 */
export function isServiceKey(token: string | null): boolean {
  const key = secretKeyOf();
  if (!token || !key || token.length !== key.length) return false;
  let diff = 0;
  for (let i = 0; i < key.length; i++) diff |= key.charCodeAt(i) ^ token.charCodeAt(i);
  return diff === 0;
}

/**
 * The service-role client, from `SUPABASE_URL` and `SUPABASE_SECRET_KEY` (legacy
 * `SUPABASE_SERVICE_ROLE_KEY`). Bypasses every database rule: system modules only
 * ({@link SERVICE_CLIENT_MODULES}).
 *
 * @returns The service-role client
 * @throws {Error} A variable is missing
 *
 * @version 0.2.0
 * @since 0.5.0
 */
export function createAdminClient(): SupabaseClient {
  const url = env('SUPABASE_URL');
  const secretKey = secretKeyOf();
  if (!url) throw new Error('Missing environment variable: SUPABASE_URL');
  if (!secretKey)
    throw new Error('Missing environment variable: SUPABASE_SECRET_KEY or SUPABASE_SERVICE_ROLE_KEY');
  return createClient(url, secretKey, { auth: { autoRefreshToken: false, persistSession: false } });
}
