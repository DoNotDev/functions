/**
 * @fileoverview Shared utilities for Firebase, Vercel and Supabase functions
 * @description Common utilities for every function implementation. Provider-neutral:
 * Supabase Edge Functions import this module, and the edge bundler resolves every
 * import in it (even a lazy `import()` that is never called). Firebase-only code
 * lives under `firebase/`.
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */


import { DEFAULT_SUBSCRIPTION, DoNotDevError, SUBSCRIPTION_STATUS, USER_ROLES, getRoleFromClaims, resolveUserSubscription } from '@donotdev/core/server';
import type {  UserRole } from '@donotdev/core/server';

export { DoNotDevError };

/**
 * The tier a user's subscription claims grant now: the tier while the subscription is active
 * or in trial, and not past its end, else the free tier. Malformed claims grant the free tier (fail closed).
 *
 * @param subscription - The `subscription` claim (Supabase `app_metadata.subscription`, Firebase custom claim)
 * @param now - The time of the check
 * @returns The effective tier
 *
 * @version 0.1.0
 * @since 0.6.0
 */
export function effectiveTier(subscription: unknown, now: Date): string {
  try {
    const resolved = resolveUserSubscription('', subscription);
    const live =
      (resolved.isActive || resolved.status === SUBSCRIPTION_STATUS.TRIALING) &&
      (resolved.subscriptionEnd === null || Date.parse(resolved.subscriptionEnd) > now.getTime());
    return live ? resolved.tier : DEFAULT_SUBSCRIPTION.tier;
  } catch {
    return DEFAULT_SUBSCRIPTION.tier;
  }
}

/**
 * The role of a Firebase auth context: the guest role without a `uid`, else the role of its
 * token's claims (`getRoleFromClaims`, the reader the browser uses; follows `overrideUserRoles`).
 *
 * @param auth - Firebase auth context from callable function
 * @returns UserRole for visibility filtering
 *
 * @version 0.2.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
export function getUserRole(
  auth: { uid?: string; token?: Record<string, unknown> } | null | undefined
): UserRole {
  return auth?.uid ? getRoleFromClaims(auth.token ?? {}) : USER_ROLES.GUEST;
}

/**
 * Creates a standardized success response
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
export function createSuccessResponse<T>(data: T): { success: true; data: T } {
  return {
    success: true,
    data,
  };
}

/**
 * Creates a standardized error response
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
export function createErrorResponse(error: unknown): {
  success: false;
  error: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };
} {
  if (error instanceof DoNotDevError) {
    return {
      success: false,
      error: {
        code: error.code,
        message: error.message,
        details: error.details,
      },
    };
  }

  if (error instanceof Error) {
    return {
      success: false,
      error: {
        code: 'internal',
        message: error.message,
      },
    };
  }

  return {
    success: false,
    error: {
      code: 'internal',
      message: 'An unexpected error occurred',
    },
  };
}
