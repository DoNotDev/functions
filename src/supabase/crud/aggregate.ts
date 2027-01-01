/**
 * @fileoverview Supabase function aggregating entity rows as their caller, in the database
 * @description COUNT, SUM, AVG, MIN, MAX, grouped or not, computed by Postgres through the data
 * API's aggregate functions (`select=g,value:amount.sum()`; PostgREST groups by the other
 * selected columns), never by fetching rows. The caller's client (`asCaller`) runs it: its
 * policies decide the rows, its grants the columns (a total, group or filter over a column the
 * caller may not read is refused). Needs the data API's aggregates on
 * (`pgrst.db_aggregates_enabled`, set by the generated SQL).
 *
 * @version 0.3.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import { DoNotDevError } from '@donotdev/core/server';
import type { AnyEntity } from '@donotdev/core/server';
import { applyWhereClause } from '@donotdev/supabase/server';

import { crudFunction } from './handler.js';
import type { CrudFunctionOptions } from './handler.js';
import { crudTargetOf, databaseError } from './rows.js';
import type { CrudTarget } from './rows.js';
import type { WriteActor } from './write.js';

/** Request payload for aggregate operations (COUNT, SUM, AVG, MIN, MAX) on entities. */
export type AggregateEntityRequest = {
  where?: Array<[string, string, unknown]>;
  aggregate: {
    field: string;
    operation: 'count' | 'sum' | 'avg' | 'min' | 'max';
  };
  groupBy?: string[];
};

/** An aggregate's answer: a number; for a `min` or `max`, the value as stored, `null` when there is none. */
export type AggregateValue = number | string | null;

/** Alias of the aggregate in the select. */
const VALUE = 'value';

/** The column of an entity field named by a request: only the entity's fields, `id` and `status`. */
function columnOf(target: CrudTarget, field: string): string {
  if (field !== 'id' && field !== 'status' && !(field in target.entity.fields)) {
    throw new DoNotDevError(`Field '${field}' is not allowed`, 'invalid-argument');
  }
  return target.mapper.toBackendField(field);
}

/**
 * Aggregates rows as the caller, in the database (see the file header).
 *
 * @param target - The entity's target
 * @param actor - The caller and its client
 * @param data - Filters, the operation and its field, the group fields
 * @returns `{ value }`, or one value per group key (`|`-joined group values): a number, and for a `min` or `max` the value as stored (a date, a text), `null` when there is none
 * @throws {DoNotDevError} `invalid-argument` (a field the entity lacks, a `min` or `max` of an encrypted field), `permission-denied` (a column the caller may not read), `internal`
 *
 * @version 0.3.0
 * @since 0.5.0
 */
export async function aggregateEntities(
  target: CrudTarget,
  actor: WriteActor,
  data: AggregateEntityRequest
): Promise<{ value: AggregateValue | Record<string, AggregateValue> }> {
  const { where = [], aggregate, groupBy = [] } = data;
  const groups = groupBy.map((field) => columnOf(target, field));
  const counted = aggregate.operation === 'count';
  const extremum = aggregate.operation === 'min' || aggregate.operation === 'max';
  if (extremum && target.piiFields.includes(aggregate.field)) {
    throw new DoNotDevError(`${aggregate.operation} of '${aggregate.field}': the field is encrypted`, 'invalid-argument');
  }
  const table = actor.db.from(target.collection);

  const total = counted ? `${VALUE}:count()` : `${VALUE}:${columnOf(target, aggregate.field)}.${aggregate.operation}()`;
  let query = table.select([...groups, total].join(','));
  for (const [field, operator, value] of where) query = applyWhereClause(query, columnOf(target, field), operator, value);
  const { data: rows, error } = await query;
  if (error) throw databaseError(error, target, 'aggregate');
  // why: a runtime select string types rows as a parser-error type; they are plain objects
  const results = (rows ?? []) as unknown as Record<string, unknown>[];
  const valueOf = (row: Record<string, unknown> | undefined): AggregateValue => {
    const value = row?.[VALUE] ?? null;
    if (extremum) return typeof value === 'number' || value === null ? value : String(value);
    return Number(value) || 0;
  };
  if (groups.length === 0) return { value: valueOf(results[0]) };
  return {
    value: Object.fromEntries(results.map((row) => [groups.map((column) => String(row[column])).join('|'), valueOf(row)])),
  };
}

/**
 * Creates the `aggregate_<collection>` function of an entity.
 *
 * @param entity - The entity
 * @param options - The app's security context
 * @returns A `(req: Request) => Promise<Response>` handler for Deno.serve
 * @throws {DoNotDevError} `internal` at creation for an entity with PII fields and no security context
 *
 * @version 0.3.0
 * @since 0.5.0
 */
export function createSupabaseAggregateEntities(entity: AnyEntity, options: CrudFunctionOptions = {}) {
  const target = crudTargetOf(entity, options.security);
  return crudFunction(
    target,
    'read',
    `aggregate_${target.collection}`,
    v.object({
      where: v.optional(v.array(v.tuple([v.string(), v.string(), v.unknown()]))),
      aggregate: v.object({ field: v.string(), operation: v.picklist(['count', 'sum', 'avg', 'min', 'max']) }),
      groupBy: v.optional(v.array(v.string())),
    }),
    (data: AggregateEntityRequest, actor) => aggregateEntities(target, actor, data)
  );
}
