// packages/functions/src/supabase/crud/list.ts

/**
 * @fileoverview Supabase function listing entity rows as their caller
 * @description The list runs with the caller's client (`asCaller`): the database's policies
 * decide which rows (owners, tenants, statuses, read conditions), its grants which fields (a
 * filter or sort on a column the caller may not read is refused). Keyset paging (core
 * `encodeKeysetCursor`: the order fields' values and the id, keyed by entity field), the legacy
 * offset, and an exact count only on request (`count: true`).
 *
 * @version 0.2.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import { decodeKeysetCursor, DoNotDevError, encodeKeysetCursor, getListCardFieldNames } from '@donotdev/core/server';
import type { AnyEntity } from '@donotdev/core/server';
import { applyWhereClause, keysetFilter } from '@donotdev/supabase/server';
import type { KeysetOrder } from '@donotdev/supabase/server';

import { crudFunction } from './handler.js';
import type { CrudFunctionOptions } from './handler.js';
import { crudTargetOf, databaseError, rowOf, selectOf } from './rows.js';
import type { CrudTarget } from './rows.js';
import type { WriteActor } from './write.js';

/** Request payload for listing entities with filtering, sorting, and pagination. */
export interface ListEntityRequest {
  where?: Array<[string, string, unknown]>;
  orderBy?: Array<[string, 'asc' | 'desc']>;
  limit?: number;
  /** Offset-based pagination (legacy) */
  startAfterId?: string;
  /** Keyset pagination (cursor-based) */
  startAfterCursor?: string;
  search?: { field: string; query: string };
  /** Also count every matching row (exact; costs a scan): only when the page shows it */
  count?: boolean;
}

/** A page of rows. */
export interface ListEntityPage {
  items: Record<string, unknown>[];
  lastVisible: string | null;
  count?: number;
  hasMore: boolean;
}

/** The column of an entity field named by a request: only the entity's fields, `id` and `status`. */
function columnOf(target: CrudTarget, field: string, use: string): string {
  if (field !== 'id' && field !== 'status' && !(field in target.entity.fields)) {
    throw new DoNotDevError(`${use} field '${field}' is not allowed`, 'invalid-argument');
  }
  return target.mapper.toBackendField(field);
}

/** A picture field of a list: the first picture's thumbnail (lists show one); any other value as it is. */
function listPicture(value: unknown, type: string | undefined): unknown {
  const first = Array.isArray(value) ? value[0] : value;
  // why: only `images` stores pictures as plain URLs; a multiselect is a list of strings too
  if (typeof first === 'string' && type === 'images') return first;
  if (typeof first === 'object' && first !== null && 'thumbUrl' in first && 'fullUrl' in first) {
    const picture = first as { thumbUrl?: unknown; fullUrl?: unknown };
    return picture.thumbUrl || picture.fullUrl || null;
  }
  return value;
}

/**
 * Lists rows as the caller (see the file header).
 *
 * @param target - The entity's target
 * @param actor - The caller and its client
 * @param data - Filters, order, limit, cursor, search, count
 * @param fields - The list's fields (absent: every field the caller sees)
 * @returns The page
 * @throws {DoNotDevError} `invalid-argument` (a field the entity lacks, a bad cursor), `permission-denied` (a column the caller may not read), `internal`
 *
 * @version 0.2.0
 * @since 0.5.0
 */
export async function listEntities(
  target: CrudTarget,
  actor: WriteActor,
  data: ListEntityRequest,
  fields?: readonly string[]
): Promise<ListEntityPage> {
  const { where = [], orderBy = [], limit = 1000, startAfterId, startAfterCursor, search } = data;
  const select = selectOf(target, actor.caller, fields);
  let query = data.count
    ? actor.db.from(target.collection).select(select, { count: 'exact' })
    : actor.db.from(target.collection).select(select);

  if (search) {
    const escaped = search.query.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
    query = query.ilike(columnOf(target, search.field, 'Search'), `%${escaped}%`);
  }
  for (const [field, operator, value] of where) {
    query = applyWhereClause(query, columnOf(target, field, 'Where'), operator, value);
  }
  // The order: the request's fields, then the id ascending (the keyset tie-break)
  const order: KeysetOrder[] = orderBy.map(([field, direction]) => ({
    column: columnOf(target, field, 'Order'),
    key: field,
    ascending: direction === 'asc',
  }));
  if (!order.some((o) => o.column === 'id')) order.push({ column: 'id', key: 'id', ascending: true });
  for (const { column, ascending } of order) query = query.order(column, { ascending });

  if (startAfterCursor) {
    query = query.or(keysetFilter(order, decodeKeysetCursor(startAfterCursor), 'id')).limit(limit);
  } else {
    const offset = startAfterId ? Number.parseInt(startAfterId, 10) : 0;
    if (Number.isNaN(offset)) throw new DoNotDevError('Invalid startAfterId', 'invalid-argument');
    query = query.range(offset, offset + limit - 1);
  }

  const { data: rows, error, count } = await query;
  if (error) throw databaseError(error, target, 'list');
  // why: a runtime select string types rows as a parser-error type; they are plain objects
  const items = ((rows ?? []) as unknown as Record<string, unknown>[]).map((raw) => {
    const row = rowOf(target, raw);
    return Object.fromEntries(Object.entries(row).map(([key, value]) => [key, listPicture(value, target.entity.fields[key]?.type)]));
  });

  const hasMore = items.length === limit;
  const last = items[items.length - 1];
  let lastVisible: string | null = null;
  if (hasMore && last) {
    // a keyset page continues with a cursor; an offset page (the first included) with the next offset
    lastVisible = startAfterCursor
      ? encodeKeysetCursor({
          id: last.id,
          orderBy: Object.fromEntries(orderBy.map(([field]) => [field, last[field] ?? null])),
        })
      : String((startAfterId ? Number.parseInt(startAfterId, 10) : 0) + items.length);
  }
  return { items, lastVisible, hasMore, ...(typeof count === 'number' ? { count } : {}) };
}

const listRequestSchema = v.object({
  where: v.optional(v.array(v.tuple([v.string(), v.string(), v.unknown()]))),
  orderBy: v.optional(v.array(v.tuple([v.pipe(v.string(), v.minLength(1)), v.picklist(['asc', 'desc'])]))),
  limit: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(1000))),
  startAfterId: v.optional(v.string()),
  startAfterCursor: v.optional(v.string()),
  search: v.optional(v.object({ field: v.string(), query: v.string() })),
  count: v.optional(v.boolean()),
});

/**
 * Creates the `list_<collection>` function (the entity's list fields) or, with `card`, the
 * `listCard_<collection>` one (its card fields). Both list the rows the caller may read.
 *
 * @param entity - The entity
 * @param card - The card list
 * @param options - The app's security context (PII)
 * @returns A `(req: Request) => Promise<Response>` handler for Deno.serve
 * @throws {DoNotDevError} `internal` at creation for an entity with PII fields and no security context
 *
 * @version 0.2.0
 * @since 0.5.0
 */
export function createSupabaseListEntities(entity: AnyEntity, card = false, options: CrudFunctionOptions = {}) {
  const target = crudTargetOf(entity, options.security);
  const fields = card ? getListCardFieldNames(entity) : entity.listFields;
  return crudFunction(
    target,
    'read',
    `${card ? 'listCard' : 'list'}_${target.collection}`,
    listRequestSchema,
    (data: ListEntityRequest, actor) => listEntities(target, actor, data, fields && fields.length > 0 ? fields : undefined)
  );
}
