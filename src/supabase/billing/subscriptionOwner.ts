/**
 * @fileoverview Whose subscription a Supabase billing request acts on
 * @description The caller's own, or another user's when the caller is an admin.
 * Internal: not re-exported from any package entry.
 *
 * @version 0.1.0
 * @since 0.5.3
 * @author AMBROISE PARK Consulting
 */

import { hasRoleAccess } from '@donotdev/core/server';

import { DoNotDevError } from '../../shared/errorHandling.js';
import type { SupabaseHandlerContext } from '../baseFunction.js';

/**
 * The user whose subscription the request acts on.
 *
 * @param requestedUserId - `userId` of the request body, when sent
 * @param caller - Id and role of the verified caller
 * @returns The caller's id, or `requestedUserId` for an admin
 * @throws {DoNotDevError} `permission-denied` when a non-admin names another user
 *
 * @version 0.1.0
 * @since 0.5.3
 */
export function subscriptionOwner(
  requestedUserId: string | undefined,
  caller: Pick<SupabaseHandlerContext, 'uid' | 'userRole'>
): string {
  if (requestedUserId === undefined || requestedUserId === caller.uid) {
    return caller.uid;
  }
  if (!hasRoleAccess(caller.userRole, 'admin')) {
    throw new DoNotDevError(
      "You can only manage your own subscription. Another user's subscription needs an admin.",
      'permission-denied'
    );
  }
  return requestedUserId;
}
