/**
 * @fileoverview What the browser learns of a failed OAuth callable
 *
 * @version 0.1.0
 * @since 0.5.3
 * @author AMBROISE PARK Consulting
 */

import { HttpsError } from 'firebase-functions/v2/https';

/**
 * The error to answer: one written for the caller passes as it is, any other (database, network,
 * provider) is replaced by a fixed message. The cause stays in the server's log.
 *
 * @param error - What the function threw
 * @param message - The fixed message
 * @returns The callable error to throw
 *
 * @version 0.1.0
 * @since 0.5.3
 */
export function callableError(error: unknown, message: string): HttpsError {
  return error instanceof HttpsError
    ? error
    : new HttpsError('internal', message);
}
