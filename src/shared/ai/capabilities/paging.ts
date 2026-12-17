// packages/functions/src/shared/ai/capabilities/paging.ts

/**
 * @fileoverview Paging of list capabilities: the CRUD contract and cursor
 * @description A list capability pages like a CRUD list: input `limit` and `startAfter`
 * (`QueryOptions`), output `hasMore` and `lastVisible` (`PaginatedQueryResult`), the cursor
 * being the CRUD keyset cursor (core `encodeKeysetCursor`). Their texts are shared by every
 * capability: `capability.paging.<field>.title` / `.description` (`describe`).
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import { decodeKeysetCursor, DoNotDevError, encodeKeysetCursor, keysetCursorValue } from '@donotdev/core/server';
import type { KeysetCursor } from '@donotdev/core/server';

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
  after: KeysetCursor | null;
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
  cursorOf: (row: T) => KeysetCursor
): Promise<{ rows: T[]; hasMore: boolean; lastVisible: string | null }> {
  const after = input.startAfter ? decodeKeysetCursor(input.startAfter) : null;
  const fetched = await read({ limit: input.limit + 1, after });
  const hasMore = fetched.length > input.limit;
  const rows = fetched.slice(0, input.limit);
  const last = rows.at(-1);
  const cursor = hasMore && last !== undefined ? cursorOf(last) : null;
  return {
    rows,
    hasMore,
    lastVisible: cursor && encodeKeysetCursor(cursor),
  };
}

/** A sort key of {@link pageOf}: the order field's value, then the row id. */
export type RowKey = readonly [string | number, string];

/** A cursor's order value as a sort key: a string or a number (what the in-memory lists order by). */
function sortValue(value: unknown): string | number {
  if (typeof value === 'string' || typeof value === 'number') return value;
  throw new DoNotDevError('Invalid cursor: the order value is not a string or a number', 'invalid-argument');
}

const compare = (a: string | number, b: string | number) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * One page of rows held in memory, by the keyset rule of the Postgres stores (`keysetFilter`):
 * ordered by `key` (its value ascending or not, then the id ascending), after `page.after`,
 * `page.limit` rows. The in-memory stores and the lists computed on the server (the admin's texts
 * and capabilities) page with it.
 *
 * @param rows - Every row
 * @param page - The store read ({@link readPage} asks one row more than the page)
 * @param field - The order field the cursor carries
 * @param key - A row's sort key
 * @param ascending - Order of the field's values (ids always ascend)
 * @returns The rows of the page
 */
export function pageOf<T>(
  rows: readonly T[],
  page: PageRequest,
  field: string,
  key: (row: T) => RowKey,
  ascending: boolean
): T[] {
  const order = (a: RowKey, b: RowKey) => (ascending ? 1 : -1) * compare(a[0], b[0]) || compare(a[1], b[1]);
  const after = page.after;
  const from: RowKey | null = after && [sortValue(keysetCursorValue(after, field)), after.id];
  return [...rows]
    .sort((a, b) => order(key(a), key(b)))
    .filter((row) => from === null || order(key(row), from) > 0)
    .slice(0, page.limit);
}
