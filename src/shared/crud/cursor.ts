// packages/functions/src/shared/crud/cursor.ts

/**
 * @fileoverview The keyset cursor of server-side lists (CRUD `list` and the AI admin lists)
 * @description One cursor for every server list: `lastVisible` / `startAfter` of the CRUD
 * contract (`QueryOptions`, `PaginatedQueryResult`), opaque to the client (base64 JSON of the
 * last row's id and its order field's value). A page starts after that row: order field past
 * the value, or the same value and the id past it (ids ascend as the tie-break), never by
 * offset. The cursor comes from the client: decoding refuses anything else (`invalid-argument`)
 * and the keyset filter quotes its values.
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import { Buffer } from 'node:buffer';

import { DoNotDevError } from '../errorHandling.js';

/** A decoded cursor: the previous page's last row (its id and its order field's value). */
export interface Cursor {
  id: string;
  orderBy: Record<string, unknown>;
}

/** The cursor of the row `id` whose order field values are `orderBy` (`{}`: ordered by id). */
export function encodeCursor(
  id: unknown,
  orderBy: Record<string, unknown>
): string {
  const cursor = { id, orderBy };
  return Buffer.from(JSON.stringify(cursor)).toString('base64');
}

/** The client's cursor, decoded; `invalid-argument` when it is not one {@link encodeCursor} made. */
export function decodeCursor(cursor: string): Cursor {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64').toString());
    // G69: Validate decoded cursor has required fields and correct types
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof parsed.id !== 'string' ||
      !parsed.id ||
      typeof parsed.orderBy !== 'object' ||
      parsed.orderBy === null ||
      Array.isArray(parsed.orderBy)
    ) {
      throw new DoNotDevError('Invalid cursor content', 'invalid-argument');
    }
    return parsed;
  } catch (error) {
    if (error instanceof DoNotDevError) throw error;
    throw new DoNotDevError('Invalid cursor format', 'invalid-argument');
  }
}

/** The cursor's value of the order field `field`; `invalid-argument` when it holds no string or number. */
export function cursorValue(cursor: Cursor, field: string): string | number {
  const value = cursor.orderBy[field];
  if (typeof value !== 'string' && typeof value !== 'number') {
    throw new DoNotDevError('Invalid cursor content', 'invalid-argument');
  }
  return value;
}

/** A column the filter may name (it is written into the filter as is). */
const COLUMN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

/** A PostgREST filter value, quoted (the cursor is the client's: no reserved character gets through). */
function quoted(value: string | number): string {
  return `"${String(value).replace(/[\\"]/g, '\\$&')}"`;
}

/**
 * The PostgREST `or` filter of the rows after `cursor` in the order `column` (ascending or
 * not), then `idColumn` ascending: `column` past the cursor's `field` value, or equal and the
 * id past the cursor's ({@link cursorValue}). `invalid-argument` on a column that is not a plain name.
 *
 * @example query.order('created_at', { ascending: false }).order('id', { ascending: true })
 *   .or(keysetFilter('created_at', false, 'createdAt', cursor))
 */
export function keysetFilter(
  column: string,
  ascending: boolean,
  field: string,
  cursor: Cursor,
  idColumn = 'id'
): string {
  if (!COLUMN.test(column) || !COLUMN.test(idColumn)) {
    throw new DoNotDevError(
      `Invalid order column: '${column}'`,
      'invalid-argument'
    );
  }
  const value = cursorValue(cursor, field);
  const past = ascending ? 'gt' : 'lt';
  return `${column}.${past}.${quoted(value)},and(${column}.eq.${quoted(value)},${idColumn}.gt.${quoted(cursor.id)})`;
}
