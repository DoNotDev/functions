/**
 * @fileoverview In-process, entity-aware CRUD for server code (Edge Functions, jobs).
 * @description The HTTP CRUD handlers serve clients. Server code that already holds
 * a Supabase client (usually the service role) reads and writes through this store
 * instead of raw `.from()` queries: entity field names in and out (snake_case
 * columns stay behind the field mapper), unknown fields rejected. The rows are the ones the
 * client may read: pass a caller's client (`asCaller`, `ctx.supabaseCaller()`) and the
 * database's rules decide; a system module passing the service-role client reads every row
 * (drafts and deleted ones included: filter on `status` where that matters).
 *
 * No role or visibility masking in code. Writes are
 * still validated: each insert row / patch against the schema of its resulting
 * status (the CRUD rules: `create`, `draft` or `update`; a patch reads the matched
 * rows first, their stored status counts), and the parse output is what is written. Server
 * code supplies every field: each required one is demanded, those a condition requires on the
 * row included (CRUD rule 9, `writeSchemasFor` without a caller).
 * A caller-chosen insert `id` is kept. Insert and patch types come from the descriptor (`CreateInput`,
 * `DraftInput`, `UpdatePatch`: write classes `program`, `user`, `derived`).
 * Atomic multi-table writes stay in SQL functions (`client.rpc`). A read-only view entity
 * (`view`) reads like any entity; its writes are refused (`assertNotView`).
 *
 * @version 0.2.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import type { SupabaseClient } from '@supabase/supabase-js';


import {
  assertNotView,
  describeEntity,
  prepareCreate,
  prepareRemove,
  prepareUpdate,
  writeSchemasFor,
} from '@donotdev/core/server';
import type {
  AnyEntity,
  CreateInput,
  CrudOperator,
  DraftInput,
  InferEntityRow,
  SecurityContext,
  UpdatePatch,
} from '@donotdev/core/server';
import { applyWhereClause } from '@donotdev/supabase/server';

import { crudTargetOf } from './rows.js';
import { writtenOf } from '../../shared/crud/written.js';
import { DoNotDevError } from '../../shared/utils.js';

/**
 * Filter operators, same vocabulary as the list handler and the client CRUD. `contains`: the
 * text column holds the value, any case (`ILIKE '%value%'`, its `\`, `%` and `_` escaped:
 * `applyWhereClause` of `@donotdev/supabase`).
 */
export type EntityStoreOperator = CrudOperator;

/** `[field, operator, value]`; field is an entity field name. */
export type EntityStoreCondition = readonly [string, EntityStoreOperator, unknown];

/** Read options of {@link EntityStore.list} and {@link EntityStore.find}. */
export interface EntityStoreQuery {
  where?: readonly EntityStoreCondition[];
  /** Entity fields to read (default: every column). `id` is always read. */
  select?: readonly string[];
  orderBy?: readonly (readonly [string, 'asc' | 'desc'])[];
  limit?: number;
}

/**
 * Loose write values: any subset of the row's fields; `null` clears a nullable column.
 * Default insert / patch type of {@link EntityStore}; `createEntityStore` narrows
 * them to the descriptor types.
 */
export type EntityStoreValues<Row> = { [K in keyof Row]?: Row[K] | null };

/**
 * Insert row of an entity store: a create, or a draft (`status: 'draft'`), with an
 * optional caller-chosen `id` (write class never, but a minted id is allowed on
 * insert: other rows may reference it).
 */
export type EntityStoreInsert<E extends AnyEntity> = (CreateInput<E> | DraftInput<E>) & { id?: string };

/** Patch of an entity store: an update, or a draft write (`status: 'draft'`). */
export type EntityStorePatch<E extends AnyEntity> = UpdatePatch<E> | DraftInput<E>;

/**
 * Entity-aware CRUD bound to one entity and one Supabase client.
 *
 * @template Row - Stored row
 * @template Insert - Insert row type
 * @template Patch - Update patch type
 */
export interface EntityStore<Row, Insert = EntityStoreValues<Row>, Patch = EntityStoreValues<Row>> {
  /** Rows matching the query. */
  list(query?: EntityStoreQuery): Promise<Row[]>;
  /** The single row matching the query, or null; more than one row is an error. */
  find(query: EntityStoreQuery): Promise<Row | null>;
  /** Row by id, or null. */
  get(id: string, options?: Pick<EntityStoreQuery, 'select'>): Promise<Row | null>;
  /**
   * Validates and inserts rows (CRUD create rules, `prepareCreate`); returns them as
   * stored (database defaults and triggers applied). Unknown fields are logged, not
   * written. A row's string `id` is kept (a minted id other rows reference); without
   * one the database mints it.
   */
  insert(values: readonly Insert[]): Promise<Row[]>;
  /**
   * Validates the patch against each row matching `where` (CRUD
   * update rules, `prepareUpdate` on each stored row), then updates those rows; returns
   * them as stored. Unknown fields are logged, not written.
   */
  update(where: readonly EntityStoreCondition[], patch: Patch): Promise<Row[]>;
  /**
   * Logical delete (CRUD rule 3) of the rows matching `where`: the update
   * `{ status: 'deleted' }`. The hard delete is not part of the store.
   */
  remove(where: readonly EntityStoreCondition[]): Promise<void>;
}

const SAFE_FIELD_NAME = /^[a-zA-Z][a-zA-Z0-9_]*$/;

/** The PostgREST filter builder methods the store uses. */
export interface Filterable {
  eq(column: string, value: unknown): this;
  neq(column: string, value: unknown): this;
  gt(column: string, value: unknown): this;
  gte(column: string, value: unknown): this;
  lt(column: string, value: unknown): this;
  lte(column: string, value: unknown): this;
  in(column: string, values: readonly unknown[]): this;
  is(column: string, value: null): this;
  not(column: string, operator: string, value: unknown): this;
  contains(column: string, value: unknown): this;
  or(filters: string): this;
  ilike(column: string, pattern: string): this;
}

/** Result of an awaited PostgREST query. */
interface QueryResult {
  data: unknown;
  error: { message: string } | null;
}

/**
 * Untyped view of the PostgREST builder: the table name is only known at runtime,
 * and the generic builder types instantiate too deeply for a dynamic table.
 */
interface Query extends Filterable, PromiseLike<QueryResult> {
  select(columns: string): Query;
  order(column: string, options: { ascending: boolean }): Query;
  limit(count: number): Query;
}

interface Table {
  select(columns: string): Query;
  insert(rows: Record<string, unknown>[]): Query;
  update(values: Record<string, unknown>): Query;
}

/** Rows read per request: the row limit of the data API. */
const READ_PAGE = 1000;

/** Ids per write request: they travel in the URL. */
const WRITE_PAGE = 200;

/** Options of {@link createEntityStore}. */
export interface EntityStoreOptions {
  /** The app's security context; required for an entity with `security.piiFields` */
  security?: SecurityContext;
}

/**
 * Creates an entity-aware CRUD store for server code. The fields of `security.piiFields` are
 * encrypted on write and decrypted on read, as in the CRUD functions. An update or a removal
 * reaches every matching row, 200 per request: above that it is not one transaction.
 *
 * @param client - Supabase client the store runs with: a caller's (`asCaller`), or the service role in a system module
 * @param entity - Entity from `defineEntity()`; its collection is the table
 * @param options - The app's security context
 * @returns Store whose rows use the entity field names; writes validated per status
 * @throws DoNotDevError `invalid-argument` on an unknown field or a write that fails its schema; `internal` at creation for an entity with PII fields and no security context
 *
 * @example
 * ```typescript
 * import { createEntityStore } from '@donotdev/functions/supabase';
 * import { productEntity } from 'entities';
 *
 * const products = createEntityStore(ctx.supabaseCaller(), productEntity);
 * // The products the caller may read
 * const rows = await products.list({ where: [['id', 'in', ids]], select: ['name', 'sku'] });
 * ```
 *
 * @version 0.3.0
 * @since 0.5.0
 */
export function createEntityStore<E extends AnyEntity>(
  client: SupabaseClient,
  entity: E,
  options: EntityStoreOptions = {}
): EntityStore<InferEntityRow<E>, EntityStoreInsert<E>, EntityStorePatch<E>> {
  type Row = InferEntityRow<E>;
  const { schemas, mapper, piiFields, security } = crudTargetOf(entity, options.security);
  const descriptor = describeEntity(entity);
  const fieldNames = Object.keys(entity.fields);
  const known = new Set(fieldNames);
  const table = entity.collection;
  const from = (): Table => client.from(table) as unknown as Table;

  const column = (field: string): string => {
    if (!known.has(field) || !SAFE_FIELD_NAME.test(field)) {
      throw new DoNotDevError(`${entity.name}: unknown field '${field}'`, 'invalid-argument');
    }
    return mapper.toBackendField(field);
  };

  const toColumns = (written: Record<string, unknown>): Record<string, unknown> => {
    const values = security && piiFields.length > 0 ? security.encryptPii(written, [...piiFields]) : written;
    const out: Record<string, unknown> = {};
    for (const [field, value] of Object.entries(values)) {
      if (value === undefined) continue;
      out[column(field)] = value;
    }
    return out;
  };

  const insertRow = (row: object): Record<string, unknown> => {
    const values = row as Record<string, unknown>;
    const written = writtenOf(prepareCreate(writeSchemasFor(schemas, descriptor, { op: 'create', values }), values), table, 'insert');
    return toColumns(typeof values.id === 'string' ? { ...written, id: values.id } : written);
  };

  /** The patch as written to one stored row (CRUD update rules). */
  const patchFor = (patch: Record<string, unknown>, stored: Record<string, unknown>): Record<string, unknown> =>
    writtenOf(
      prepareUpdate(writeSchemasFor(schemas, descriptor, { op: 'update', values: patch, stored }), { id: String(stored.id), patch, stored }),
      table,
      'update'
    );

  const fromRows = (data: unknown): Row[] => ((data ?? []) as Record<string, unknown>[]).map((stored) => {
    const row = mapper.fromBackendRow(stored) as Record<string, unknown>;
    return (security && piiFields.length > 0 ? security.decryptPii(row, [...piiFields]) : row) as Row;
  });

  const fail = (operation: string, error: { message: string }): never => {
    throw new DoNotDevError(`${operation} ${table}: ${error.message}`, 'internal');
  };

  const selectList = (select: readonly string[] | undefined): string =>
    select && select.length > 0 ? [...new Set(['id', ...select])].map(column).join(', ') : '*';

  const filtered = (query: Query, where: readonly EntityStoreCondition[]): Query => {
    let q = query;
    for (const [field, operator, value] of where) q = applyWhereClause(q, column(field), operator, value);
    return q;
  };

  const list = async (query: EntityStoreQuery = {}): Promise<Row[]> => {
    let q = filtered(from().select(selectList(query.select)), query.where ?? []);
    for (const [field, direction] of query.orderBy ?? []) q = q.order(column(field), { ascending: direction === 'asc' });
    if (query.limit !== undefined) q = q.limit(query.limit);
    const { data, error } = await q;
    if (error) fail('list', error);
    return fromRows(data);
  };

  const find = async (query: EntityStoreQuery): Promise<Row | null> => {
    const rows = await list({ ...query, limit: 2 });
    if (rows.length > 1) throw new DoNotDevError(`${entity.name}: more than one row matches`, 'internal');
    return rows[0] ?? null;
  };

  /** Every row matching `where`, read by pages in id order. */
  const matching = async (where: readonly EntityStoreCondition[], select?: readonly string[]): Promise<Record<string, unknown>[]> => {
    const rows: Record<string, unknown>[] = [];
    for (;;) {
      const last = rows.at(-1);
      const page = (await list({
        where: last ? [...where, ['id', '>', last.id]] : where,
        select,
        orderBy: [['id', 'asc']],
        limit: READ_PAGE,
      })) as Record<string, unknown>[];
      rows.push(...page);
      if (page.length < READ_PAGE) return rows;
    }
  };

  /** Writes the columns to the rows still matching `where`; returns them as stored. */
  const writeTo = async (
    operation: 'update' | 'remove',
    where: readonly EntityStoreCondition[],
    targets: readonly Record<string, unknown>[],
    columns: Record<string, unknown>
  ): Promise<unknown[]> => {
    const written: unknown[] = [];
    for (let start = 0; start < targets.length; start += WRITE_PAGE) {
      const ids = targets.slice(start, start + WRITE_PAGE).map((row) => row.id);
      const { data, error } = await filtered(from().update(columns), [...where, ['id', 'in', ids]]).select(operation === 'remove' ? 'id' : '*');
      if (error) fail(operation, error);
      written.push(...((data ?? []) as unknown[]));
    }
    return written;
  };

  return {
    list,
    find,
    get: (id, options) => find({ ...options, where: [['id', '==', id]] }),

    async insert(values) {
      assertNotView(entity, 'create');
      if (values.length === 0) return [];
      const { data, error } = await from()
        .insert(values.map(insertRow))
        .select('*');
      if (error) fail('insert', error);
      return fromRows(data);
    },

    async update(where, patch) {
      assertNotView(entity, 'update');
      if (where.length === 0) throw new DoNotDevError(`${entity.name}: update without a condition`, 'invalid-argument');
      const values = patch as Record<string, unknown>;
      const targets = await matching(where);
      if (targets.length === 0) return [];
      let written: Record<string, unknown> = {};
      for (const row of targets) written = patchFor(values, row);
      return fromRows(await writeTo('update', where, targets, toColumns(written)));
    },

    async remove(where) {
      assertNotView(entity, 'delete');
      if (where.length === 0) throw new DoNotDevError(`${entity.name}: remove without a condition`, 'invalid-argument');
      const targets = await matching(where, ['id']);
      const first = targets[0];
      if (!first) return;
      const written = writtenOf(prepareRemove(schemas, String(first.id)), table, 'remove');
      await writeTo('remove', where, targets, toColumns(written));
    },
  };
}
