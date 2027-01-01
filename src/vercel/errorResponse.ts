/**
 * @fileoverview The HTTP answer of a failed Vercel function
 * @description One mapping from the framework's error codes to HTTP statuses, for every handler
 *
 * @version 0.1.0
 * @since 0.5.3
 * @author AMBROISE PARK Consulting
 */

import type { NextApiResponse } from 'next';

import { DoNotDevError, handleError } from '../shared/errorHandling.js';

const STATUS_BY_CODE: Record<string, number> = {
  'invalid-argument': 400,
  'validation-failed': 400,
  unauthenticated: 401,
  'permission-denied': 403,
  'not-found': 404,
  'already-exists': 409,
  'rate-limit-exceeded': 429,
  'deadline-exceeded': 504,
  unavailable: 503,
};

/**
 * Answers a failed request with the status of its error code (500 for an unknown one) and
 * `{ error: message }`.
 *
 * @param res - The response
 * @param error - What the handler caught
 * @returns The sent response
 *
 * @version 0.1.0
 * @since 0.5.3
 */
export function answerError(res: NextApiResponse, error: unknown) {
  try {
    handleError(error);
  } catch (classified) {
    if (classified instanceof DoNotDevError) {
      return res
        .status(STATUS_BY_CODE[classified.code] ?? 500)
        .json({ error: classified.message });
    }
    return res.status(500).json({ error: 'Internal server error' });
  }
}
