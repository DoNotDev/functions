// packages/functions/src/shared/ai/capabilities/paging.ts

/**
 * @fileoverview Paging of list capabilities: the CRUD contract and cursor
 * @description A list capability pages like a CRUD list: input `limit` and `startAfter`
 * (`QueryOptions`), output `hasMore` and `lastVisible` (`PaginatedQueryResult`), the cursor
 * being the CRUD keyset cursor (`shared/crud/cursor.ts`). Their texts are shared by every
 * capability: `capability.paging.<field>.title` / `.description` (`describe`).
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import { decodeCursor, encodeCursor } from '../../crud/cursor.js';
import type { Cursor } from '../../crud/cursor.js';

/** Most rows of one page, and the page size when `limit` is not given. */
export const PAGE_MAX = 100;

/** Longest cursor a client may send back. */
const CURSOR_MAX = 1_024;

/** The paging fields of a list capability's input (spread into its `v.object`). */
export const PageInputFields = {
  limit: v.optional(
    v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(PAGE_MAX)),
    PAGE_MAX
  ),
  /** The previous page's `lastVisible`; absent or null: the first page. */
  startAfter: v.optional(
    v.nullable(v.pipe(v.string(), v.minLength(1), v.maxLength(CURSOR_MAX)))
  ),
};

/** The paging fields of a list capability's output (spread into its `v.object`). */
export const PageOutputFields = {
  hasMore: v.boolean(),
  /** The cursor of the next page; null on the last one. */
  lastVisible: v.nullable(v.string()),
};

/** The paging fields, titled by `capability.paging.<field>` in every capability. */
export const PAGING_FIELDS: ReadonlySet<string> = new Set([
  ...Object.keys(PageInputFields),
  ...Object.keys(PageOutputFields),
]);

/** What a store reads for one page: at most `limit` rows after the `after` row (keyset). */
export interface PageRequest {
  limit: number;
  after: Cursor | null;
}

/**
 * One page of a list: asks the store one row more than `limit` (is there a next page), keeps
 * `limit`, and gives the cursor of the last row kept when there is more.
 *
 * @param input - The capability's validated paging input
 * @param read - The store read
 * @param cursorOf - A row's cursor (its id and order field value)
 * @returns The rows of the page and the paging output fields
 */
export async function readPage<T>(
  input: { limit: number; startAfter?: string | null },
  read: (page: PageRequest) => Promise<readonly T[]>,
  cursorOf: (row: T) => Cursor
): Promise<{ rows: T[]; hasMore: boolean; lastVisible: string | null }> {
  const after = input.startAfter ? decodeCursor(input.startAfter) : null;
  const fetched = await read({ limit: input.limit + 1, after });
  const hasMore = fetched.length > input.limit;
  const rows = fetched.slice(0, input.limit);
  const last = rows.at(-1);
  const cursor = hasMore && last !== undefined ? cursorOf(last) : null;
  return {
    rows,
    hasMore,
    lastVisible: cursor && encodeCursor(cursor.id, cursor.orderBy),
  };
}
