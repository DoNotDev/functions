/**
 * @fileoverview Claims a user never writes
 * @description The one list of the claims that decide access, plan or identity, and the checks
 * the self-service claims functions (Firebase, Supabase, Vercel) run on a request.
 *
 * @version 0.1.0
 * @since 0.5.3
 * @author AMBROISE PARK Consulting
 */

import { DoNotDevError } from '@donotdev/core/server';

/**
 * Claims that decide a role, a plan, a tenant or an identity: only the server writes them.
 *
 * @version 0.1.0
 * @since 0.5.3
 */
export const PROTECTED_CLAIM_KEYS: ReadonlySet<string> = new Set([
  'admin',
  'isAdmin',
  'isSuper',
  'isSuperAdmin',
  'role',
  'roles',
  'permissions',
  'superuser',
  'moderator',
  'staff',
  'elevated',
  'plan',
  'tier',
  'subscription',
  'features',
  'tenant_id',
  'provider',
  'providers',
  'sub',
  'iss',
  'aud',
]);

/**
 * The claims an app lets its users set on themselves. Fails when the function is created if
 * the app lists a protected one.
 *
 * @param allowedClaimKeys - The app's allowlist
 * @returns The allowlist as a set
 *
 * @version 0.1.0
 * @since 0.5.3
 */
export function selfAssignableClaims(
  allowedClaimKeys: readonly string[]
): ReadonlySet<string> {
  const blocked = allowedClaimKeys.find((key) => PROTECTED_CLAIM_KEYS.has(key));
  if (blocked !== undefined) {
    throw new Error(
      `Claim key "${blocked}" is blocked: it is a privilege-escalation vector and cannot be self-assigned.`
    );
  }
  return new Set(allowedClaimKeys);
}

/**
 * Refuses claims that are not in the app's allowlist.
 *
 * @param claims - The claims of the request
 * @param allowed - The allowlist ({@link selfAssignableClaims})
 *
 * @version 0.1.0
 * @since 0.5.3
 */
export function assertClaimsAllowed(
  claims: Record<string, unknown>,
  allowed: ReadonlySet<string>
): void {
  const refused = Object.keys(claims).filter((key) => !allowed.has(key));
  if (refused.length > 0) {
    throw new DoNotDevError(
      `Claim keys not allowed: ${refused.join(', ')}`,
      'permission-denied'
    );
  }
}

/**
 * Refuses a write or a removal that names a protected claim.
 *
 * @param keys - The claim names of the request
 * @param action - What the caller tried, for the message
 *
 * @version 0.1.0
 * @since 0.5.3
 */
export function assertNoProtectedClaims(
  keys: readonly string[],
  action: 'set' | 'removed'
): void {
  const blocked = keys.filter((key) => PROTECTED_CLAIM_KEYS.has(key));
  if (blocked.length > 0) {
    throw new DoNotDevError(
      `Protected claims cannot be ${action}: ${blocked.join(', ')}`,
      'permission-denied'
    );
  }
}
