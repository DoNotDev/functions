/**
 * @fileoverview Who the `send-email` function writes to
 * @description One rule: a caller writes to their own verified address, an admin to anyone.
 * Internal: not re-exported from any package entry.
 *
 * @version 0.1.0
 * @since 0.5.3
 * @author AMBROISE PARK Consulting
 */

import { hasRoleAccess } from '@donotdev/core/server';

import { DoNotDevError } from '../../shared/errorHandling.js';
import type { SupabaseHandlerContext } from '../baseFunction.js';
import { createAdminClient } from '../serviceClient.js';

/**
 * The address the email goes to.
 *
 * @param requestedTo - `to` of the request body, when sent
 * @param caller - Id and role of the verified caller
 * @returns `requestedTo` for an admin, otherwise the caller's own verified address
 * @throws {DoNotDevError} `permission-denied` when a non-admin names another address, or the
 * caller's own address is not verified
 *
 * @version 0.1.0
 * @since 0.5.3
 */
export async function emailRecipient(
  requestedTo: string | undefined,
  caller: Pick<SupabaseHandlerContext, 'uid' | 'userRole'>
): Promise<string> {
  if (requestedTo !== undefined && hasRoleAccess(caller.userRole, 'admin')) {
    return requestedTo;
  }
  const { data, error } = await createAdminClient().auth.admin.getUserById(
    caller.uid
  );
  if (error) throw error;
  const { email, email_confirmed_at: confirmedAt } = data.user;
  if (!email || !confirmedAt) {
    throw new DoNotDevError(
      'Your email address is not verified. Verify it, then try again.',
      'permission-denied'
    );
  }
  if (
    requestedTo !== undefined &&
    requestedTo.toLowerCase() !== email.toLowerCase()
  ) {
    throw new DoNotDevError(
      'You can only send this email to your own address. Another address needs an admin.',
      'permission-denied'
    );
  }
  return email;
}
