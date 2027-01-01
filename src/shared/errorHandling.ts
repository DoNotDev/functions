/**
 * @fileoverview Shared Error Handling
 * @description Platform-agnostic error classification. Always throws DoNotDevError.
 * Platform adapters (Firebase baseFunction, Vercel route handler) catch and convert.
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */

import type { EntityHookError, ErrorCode } from '@donotdev/core/server';
import { DoNotDevError, ERROR_CODE_HTTP_STATUS } from '@donotdev/core/server';

export { DoNotDevError };

/**
 * Classify and throw a DoNotDevError from any unknown error.
 * Pure classification — no platform imports, no env detection.
 *
 * @param error - The error to handle
 * @throws DoNotDevError always
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
export function handleError(error: unknown): never {
  if (
    process.env.NODE_ENV === 'development' &&
    !(error instanceof DoNotDevError) &&
    !(error instanceof Error && error.name === 'ValiError') &&
    !(error instanceof Error && error.name === 'EntityHookError')
  ) {
    console.error('Function error:', error);
  }

  let code: ErrorCode;
  let message: string;
  let details: unknown;

  if (error instanceof DoNotDevError) {
    code = error.code;
    message = error.message;
    details = error.details;
  } else if (
    error &&
    typeof error === 'object' &&
    'issues' in error &&
    ((error instanceof Error && error.name === 'ValiError') ||
      ('name' in error && error.name === 'ValiError'))
  ) {
    code = 'invalid-argument';
    message = 'Validation failed';
    details = { validationErrors: error.issues };
  } else if (
    error &&
    typeof error === 'object' &&
    'type' in error &&
    ((error instanceof Error && error.name === 'EntityHookError') ||
      ('name' in error && error.name === 'EntityHookError'))
  ) {
    const entityError = error as EntityHookError;
    switch (entityError.type) {
      case 'PERMISSION_DENIED':
        code = 'permission-denied';
        break;
      case 'NOT_FOUND':
        code = 'not-found';
        break;
      case 'ALREADY_EXISTS':
        code = 'already-exists';
        break;
      case 'VALIDATION_ERROR':
        code = 'invalid-argument';
        break;
      case 'NETWORK_ERROR':
        code = 'unavailable';
        break;
      default:
        code = 'internal';
    }
    message = entityError.message;
    details = undefined;
  } else {
    code = 'internal';
    message = 'An unexpected error occurred';
    details = undefined;
  }

  if (code === 'internal') {
    message = 'An unexpected error occurred';
  }

  throw new DoNotDevError(
    message,
    code,
    details ? { details } : undefined
  );
}

/** The HTTP status of an error code. */
export type HttpErrorStatus = (typeof ERROR_CODE_HTTP_STATUS)[ErrorCode];

/** An HTTP error answer of a server function: its status and `{ error, code }` body. */
export interface HttpError {
  status: HttpErrorStatus;
  body: { error: string; code: string };
}

/**
 * The HTTP answer of an error code: the status of `code` (`ERROR_CODE_HTTP_STATUS`), the body
 * `{ error, code }` where `code` is `reason` when given (a more precise code, e.g.
 * `AI_ERROR.IN_PROGRESS` with `already-exists`). The message must be caller-safe.
 *
 * @param code - The error code
 * @param error - Caller-safe message
 * @param reason - A more precise code for the body
 * @returns Status and body
 *
 * @version 0.1.0
 * @since 0.5.0
 */
export function httpError(code: ErrorCode, error: string, reason?: string): HttpError {
  return { status: ERROR_CODE_HTTP_STATUS[code], body: { error, code: reason ?? code } };
}

/**
 * The HTTP answer of a `DoNotDevError`: {@link httpError} of its code, its `details.reason` (a
 * string) as the body code when set. An `internal` / `unknown` error never shows its message.
 *
 * @param error - The error
 * @returns Status and body
 *
 * @version 0.1.0
 * @since 0.5.0
 */
export function httpErrorOf(error: DoNotDevError): HttpError {
  const reason: unknown = error.details?.reason;
  const hidden = error.code === 'internal' || error.code === 'unknown';
  return httpError(
    error.code,
    hidden ? 'An unexpected error occurred' : error.message,
    typeof reason === 'string' ? reason : undefined
  );
}
