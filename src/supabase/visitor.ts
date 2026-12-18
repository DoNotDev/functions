// packages/functions/src/supabase/visitor.ts

/**
 * @fileoverview Site visitors as callers (C2-B)
 * @description A widget visitor (a chat on one of many sites) is no user: the widget sends its
 * site's public key and a visitor id, the app resolves the key to its tenant, and the request
 * runs as a visitor caller of that tenant (`asCaller` mints role `dndev_visitor`, `sub` the
 * visitor id, `app_metadata.tenant_id`), so the database lets it read only its tenant's public
 * rows and its own conversation. The site key is public by design: the requests count per
 * client IP (the guest limit) and per site ({@link VisitorOptions.rateLimit}).
 *
 * @version 0.1.0
 * @since 0.6.0
 * @author AMBROISE PARK Consulting
 */

import { DEFAULT_SUBSCRIPTION } from '@donotdev/core/server';
import type { RequestHeaderReader } from '@donotdev/core/server';

import type { CallerSession } from './caller.js';
import type { RateLimitConfig } from './utils/rateLimiter.js';

/** Header carrying the site's public key. */
export const SITE_KEY_HEADER = 'x-dndev-site-key';

/** Header carrying the visitor's id (a UUID the widget keeps). */
export const VISITOR_ID_HEADER = 'x-dndev-visitor';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The tenant of a site key, or null for an unknown or revoked key (the app's own lookup).
 * `origin` is the page's origin as the browser sent it (null without one): a key valid on named
 * sites only resolves to null elsewhere. Outside a browser the header is free to set.
 */
export type SiteKeyResolver = (siteKey: string, origin: string | null) => Promise<string | null>;

/**
 * Visitors of a function (`createSupabaseHandler` / `createAIFunction` option `visitors`).
 *
 * @version 0.1.0
 * @since 0.6.0
 */
export interface VisitorOptions {
  /** The app's lookup of a site key's tenant */
  resolveSiteKey: SiteKeyResolver;
  /** Limit of all visitors of one site together (per tenant) */
  rateLimit: RateLimitConfig;
}

/**
 * The session of a visitor of a tenant's site.
 *
 * @param tenantId - The site's tenant
 * @param visitorId - The visitor (a UUID: it is the token's `sub`)
 * @returns The visitor's session (guest rights, bound to the tenant)
 *
 * @version 0.1.0
 * @since 0.6.0
 */
export function visitorSession(tenantId: string, visitorId: string): CallerSession {
  return {
    caller: { uid: null, role: 'guest', tier: DEFAULT_SUBSCRIPTION.tier, memberships: [], visitor: { tenantId, visitorId } },
    appMetadata: { tenant_id: tenantId },
  };
}

/**
 * The visitor of a request without a user session: its site key resolved to a tenant, its
 * visitor id (a new one when the widget sends none or a malformed one). Null without a site key.
 *
 * @param headers - The request headers
 * @param options - The visitors' options
 * @returns The visitor's session, or null when the request names no site
 * @throws {Error} `Unknown site key` when the key resolves to no tenant
 *
 * @version 0.1.0
 * @since 0.6.0
 */
export async function visitorOf(headers: RequestHeaderReader, options: VisitorOptions): Promise<CallerSession | null> {
  const siteKey = headers.get(SITE_KEY_HEADER)?.trim();
  if (!siteKey) return null;
  const tenantId = await options.resolveSiteKey(siteKey, headers.get('origin'));
  if (!tenantId) throw new Error('Unknown site key');
  const sent = headers.get(VISITOR_ID_HEADER)?.trim();
  return visitorSession(tenantId, sent && UUID.test(sent) ? sent : crypto.randomUUID());
}
