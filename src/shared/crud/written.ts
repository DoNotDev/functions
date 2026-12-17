// packages/functions/src/shared/crud/written.ts

/**
 * @fileoverview What a server write stores
 * @description The server side of a CRUD rule result (`prepareCreate` / `prepareUpdate` /
 * `prepareRemove`, core/schemas crud/): logs the unknown fields (CRUD rule 8: neither
 * silent nor blocking) and returns the stored values or throws. Every server write site
 * (bulk, create, update, entity store) calls it. A store without a database `required`
 * check also refuses an incomplete row with `assertStoredRow` (CRUD rule 9).
 *
 * @version 0.1.0
 * @since 0.3.0
 * @author AMBROISE PARK Consulting
 */

import { DoNotDevError, storedRequiredIssues } from '@donotdev/core/server';
import type { EntityDescriptor, PreparedWrite } from '@donotdev/core/server';

/**
 * The values a server write stores.
 *
 * @param result - The CRUD rule result
 * @param collection - Collection written (named in the log and the error)
 * @param locator - Write site / row (e.g. `update`, `inserts[2]`)
 * @returns The rule's `written`
 * @throws {DoNotDevError} `invalid-argument` with `details.validationErrors` (the server wire
 *   contract, a Firebase `FunctionsErrorCode`) when the write is invalid
 *
 * @example
 * ```typescript
 * const row = writtenOf(prepareCreate(schemas, payload), collection, 'create');
 * ```
 *
 * @version 0.1.0
 * @since 0.3.0
 * @author AMBROISE PARK Consulting
 */
export function writtenOf(
  result: PreparedWrite,
  collection: string,
  locator: string
): Record<string, unknown> {
  if (result.unknownKeys.length > 0) {
    console.warn(
      `[dndev] ${collection} ${locator}: fields the entity does not have, not written: ${result.unknownKeys.join(', ')}`
    );
  }
  if (result.ok) return result.written;
  const messages = result.issues
    .map((issue) => `${issue.path?.map((p) => String(p.key)).join('.') || 'root'}: ${issue.message}`)
    .join('; ');
  throw new DoNotDevError(
    `Validation failed on ${collection} ${locator}: ${messages}`,
    'invalid-argument',
    { details: { validationErrors: result.issues } }
  );
}

/**
 * Refuses a row about to be stored in a store without a database `required` check
 * (Firestore: the Firebase create / update functions, the bulk with `descriptor`) when it
 * lacks a required field outside draft and deleted (`storedRequiredIssues` of core, the twin
 * of the Supabase `required` CHECK). Thrown like {@link writtenOf}: the server wire error.
 *
 * @param descriptor - `describeEntity(entity)`
 * @param row - The whole row as it will be stored: the created row, or the stored row with
 *   the update's written values
 * @param collection - Collection written (named in the error)
 * @param locator - Write site / row (e.g. `create`, `updates[2]`)
 * @throws {DoNotDevError} `invalid-argument` with `details.validationErrors` (one issue per
 *   empty required field, `path[0].key` the field)
 *
 * @example
 * ```typescript
 * assertStoredRow(descriptor, { ...stored, ...written }, collection, 'update');
 * ```
 *
 * @version 0.1.0
 * @since 0.6.0
 * @author AMBROISE PARK Consulting
 */
export function assertStoredRow(
  descriptor: EntityDescriptor,
  row: Readonly<Record<string, unknown>>,
  collection: string,
  locator: string
): void {
  const issues = storedRequiredIssues(descriptor, row);
  if (issues.length === 0) return;
  const messages = issues.map((issue) => `${String(issue.path?.[0]?.key)}: ${issue.message}`).join('; ');
  throw new DoNotDevError(
    `Validation failed on ${collection} ${locator}: ${messages}`,
    'invalid-argument',
    { details: { validationErrors: issues } }
  );
}
