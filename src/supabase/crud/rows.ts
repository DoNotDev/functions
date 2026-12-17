// packages/functions/src/supabase/crud/rows.ts

/**
 * @fileoverview What every Supabase CRUD operation of one entity shares
 * @description Every CRUD read and write runs as its caller (`asCaller`): row policies decide
 * which rows, column grants which columns, so this module holds no row filter and no field
 * mask. It names the columns a caller's role selects (a role selecting a column it was not
 * granted fails), embeds the companion table `<table>__private` of fields whose audience is per
 * row (owner, tenant role: E2-A; its own policies decide), maps rows to entity field names
 * (PII decrypted), maps database errors to framework errors (`databaseError`: refusals, the
 * editable guard, generated CHECKs, app rules, unique and foreign keys), and the rate limit of each
 * operation (`security.rateLimit`, else the defaults).
 *
 * @version 0.1.0
 * @since 0.6.0
 * @author AMBROISE PARK Consulting
 */

import { createSchemas, DoNotDevError, EDITABLE_GUARD_SQLSTATE, ERROR_CODES } from '@donotdev/core/server';
import type { AnyEntity, Caller, SecurityContext } from '@donotdev/core/server';
import { parseCheckConstraintName } from '@donotdev/supabase/checks';
import type { CheckRule } from '@donotdev/supabase/checks';
import {
  companionFieldsOf,
  createEntityAwareMapper,
  readCallerOfDbRole,
  readFieldsOf,
} from '@donotdev/supabase/server';

import { databaseRoleOf } from '../caller.js';
import { DEFAULT_RATE_LIMITS } from '../utils/rateLimiter.js';
import type { RateLimitConfig } from '../utils/rateLimiter.js';

/** The CRUD operations of an entity, as rate limits name them. */
export type CrudOperation = 'read' | 'create' | 'update' | 'delete';

/** What every operation of one entity needs, built once per entity ({@link crudTargetOf}). */
export interface CrudTarget {
  entity: AnyEntity;
  /** The table */
  collection: string;
  schemas: ReturnType<typeof createSchemas>;
  /** Entity field name ↔ column */
  mapper: ReturnType<typeof createEntityAwareMapper>;
  /** Fields whose audience is per row (owner, tenant role): stored in `<collection>__private` */
  privateFields: readonly string[];
  /** Fields encrypted at rest (`security.piiFields`) */
  piiFields: readonly string[];
  /** The app's security context (PII, audit); required when `piiFields` is not empty */
  security?: SecurityContext;
}

/**
 * The target of an entity's CRUD operations.
 *
 * @param entity - The entity
 * @param security - The app's security context (PII encryption, audit)
 * @returns The target
 * @throws {DoNotDevError} `internal` when the entity declares `security.piiFields` and no security context is given (no PII is ever stored in clear)
 *
 * @version 0.1.0
 * @since 0.6.0
 */
export function crudTargetOf(entity: AnyEntity, security?: SecurityContext): CrudTarget {
  const schemas = createSchemas(entity);
  const piiFields = entity.security?.piiFields ?? [];
  if (piiFields.length > 0 && !security) {
    throw new DoNotDevError(
      `${entity.name} declares security.piiFields: pass the app's security context to its CRUD functions`,
      'internal'
    );
  }
  return {
    entity,
    collection: entity.collection,
    schemas,
    mapper: createEntityAwareMapper(Object.keys(entity.fields)),
    privateFields: companionFieldsOf(schemas.get),
    piiFields,
    ...(security ? { security } : {}),
  };
}

/** The companion table of the per-row fields (E2-A). */
export function privateTableOf(target: CrudTarget): string {
  return `${target.collection}__private`;
}

/**
 * The PostgREST select of a caller: the columns its database role was granted (the read
 * columns of the client adapter for that role, `readFieldsOf`; `id` and `status` always), and
 * for a signed-in caller the per-row fields embedded from `<table>__private` (its policies
 * decide the row: null when hidden). `fields` narrows it (a list's fields).
 *
 * @param target - The entity's target
 * @param caller - The caller
 * @param fields - Only these fields (absent: every field the caller may read)
 * @returns The select string
 *
 * @version 0.1.0
 * @since 0.6.0
 */
export function selectOf(target: CrudTarget, caller: Caller, fields?: readonly string[]): string {
  const { main, companion } = readFieldsOf(target.schemas.get, readCallerOfDbRole(databaseRoleOf(caller)));
  const wanted = (field: string): boolean => !fields || fields.includes(field);
  const column = (field: string): string => target.mapper.toBackendField(field);
  const columns = new Set(['id', 'status', ...main.filter(wanted).map(column)]);
  const own = companion.filter(wanted).map(column);
  return [...columns, ...(own.length > 0 ? [`${privateTableOf(target)}(${own.join(',')})`] : [])].join(',');
}

/**
 * A row as read (columns, the embedded private part) keyed by entity field name, PII decrypted.
 *
 * @param target - The entity's target
 * @param raw - The row PostgREST returned
 * @returns The row
 *
 * @version 0.1.0
 * @since 0.6.0
 */
export function rowOf(target: CrudTarget, raw: Record<string, unknown>): Record<string, unknown> {
  const { [privateTableOf(target)]: embedded, ...columns } = raw;
  const part = Array.isArray(embedded) ? embedded[0] : embedded;
  const merged = typeof part === 'object' && part !== null ? { ...(part as Record<string, unknown>), ...columns } : columns;
  const row = target.mapper.fromBackendRow(merged) as Record<string, unknown>;
  return target.security && target.piiFields.length > 0 ? target.security.decryptPii(row, [...target.piiFields]) : row;
}

/** Postgres / PostgREST codes of a refusal for the caller: privilege or policy, no row matched. */
const REFUSED_CODES: ReadonlySet<string> = new Set(['42501', 'PGRST116']);

/** SQLSTATEs an app rule is raised with: `check_violation` and plpgsql's default `raise_exception`. */
const APP_RULE_CODES: ReadonlySet<string> = new Set(['23514', 'P0001']);

/** An app rule message: a snake_case code, alone or followed by `:` and its detail. */
const APP_RULE_MESSAGE = /^([a-z][a-z0-9_]*)(?::|$)/;

/** Constraint name in a Postgres CHECK violation message. */
const CONSTRAINT_IN_MESSAGE = /violates check constraint "([^"]+)"/;

/** i18n key the client shows for a generated CHECK rule (`crud` namespace, `{{field}}` = field label). */
const CHECK_RULE_I18N_KEYS: Readonly<Record<CheckRule, string>> = {
  required: 'crud:childRows.required',
  length: 'crud:childRows.invalidValue',
  pattern: 'crud:childRows.invalidValue',
  options: 'crud:childRows.invalidValue',
  range: 'crud:childRows.invalidValue',
  integer: 'crud:childRows.invalidValue',
  json: 'crud:childRows.invalidValue',
};

/** A database error as PostgREST returns it. */
export interface DatabaseError {
  code?: string;
  message: string;
  /** The `DETAIL` of the exception (the editable guard: JSON `{ column, rule }`) */
  details?: string | null;
}

/** The entity field of a column. */
function fieldOfColumn(target: CrudTarget, column: string): string {
  // One column in, one field name out (the mapper maps every key)
  return Object.keys(target.mapper.fromBackendRow({ [column]: null }))[0] ?? column;
}

/** The column and rule the editable guard names in its `DETAIL` (JSON), else nothing. */
function guardDetail(error: DatabaseError): { column?: string; rule?: string } {
  try {
    const parsed: unknown = JSON.parse(error.details ?? '');
    if (typeof parsed !== 'object' || parsed === null) return {};
    const { column, rule } = parsed as Record<string, unknown>;
    return { ...(typeof column === 'string' && { column }), ...(typeof rule === 'string' && { rule }) };
  } catch {
    return {};
  }
}

/**
 * The framework error of a database error on an operation of the entity:
 * - a refusal for the caller (`42501` privilege or policy, no row matched) is
 *   `permission-denied` (`details.reason` `database`); the editable guard
 *   (`EDITABLE_GUARD_SQLSTATE`) too, naming the field and the rule (`details.field`, `rule`);
 * - a generated CHECK (`<table>_<column>_<rule>`, `23514`) is `validation-failed` naming the
 *   field, the rule, the constraint and the i18n key of the client message;
 * - an app rule raised as `<code>[:<detail>]` (`23514` / `P0001`, e.g. `publish_blocked:image`)
 *   is `validation-failed` with `details.reason` the code;
 * - a unique violation `already-exists`, a foreign key violation `invalid-argument`
 *   (`details.reason` `reference`), the create rate limit (`PT429`) `rate-limit-exceeded`, a
 *   malformed value (`22P02`) or another CHECK `invalid-argument`; anything else `internal`.
 *
 * @param error - The PostgREST error
 * @param target - The entity's target (its table, the column ↔ field mapper)
 * @param op - The operation
 * @returns The error to throw
 *
 * @version 0.2.0
 * @since 0.6.0
 */
export function databaseError(error: DatabaseError, target: CrudTarget, op: string): DoNotDevError {
  const { collection } = target;
  const code = error.code ?? '';
  const where = { collection, op };
  if (REFUSED_CODES.has(code)) {
    return new DoNotDevError('Not allowed', ERROR_CODES.PERMISSION_DENIED, { details: { ...where, reason: 'database' } });
  }
  if (code === EDITABLE_GUARD_SQLSTATE) {
    const { column, rule } = guardDetail(error);
    return new DoNotDevError('Not allowed', ERROR_CODES.PERMISSION_DENIED, {
      details: {
        ...where,
        reason: 'field',
        ...(column !== undefined && { field: fieldOfColumn(target, column) }),
        ...(rule !== undefined && { rule }),
      },
    });
  }
  if (code === '23514') {
    const constraint = error.message.match(CONSTRAINT_IN_MESSAGE)?.[1];
    const parsed = constraint ? parseCheckConstraintName(collection, constraint) : null;
    if (constraint && parsed) {
      return new DoNotDevError('Validation failed.', ERROR_CODES.VALIDATION_FAILED, {
        source: 'validation',
        details: {
          ...where,
          field: fieldOfColumn(target, parsed.column),
          rule: parsed.rule,
          constraint,
          i18nKey: CHECK_RULE_I18N_KEYS[parsed.rule],
        },
      });
    }
  }
  if (APP_RULE_CODES.has(code)) {
    const reason = error.message.match(APP_RULE_MESSAGE)?.[1];
    if (reason) {
      return new DoNotDevError(`${collection}: ${error.message}`, ERROR_CODES.VALIDATION_FAILED, {
        source: 'validation',
        details: { ...where, reason },
      });
    }
  }
  if (code === '23505') return new DoNotDevError(`Duplicate in ${collection}`, ERROR_CODES.ALREADY_EXISTS, { details: where });
  if (code === '23503') {
    return new DoNotDevError(`${collection}: a referenced or referencing row blocks the ${op}`, ERROR_CODES.INVALID_ARGUMENT, {
      details: { ...where, reason: 'reference' },
    });
  }
  if (code === 'PT429') return new DoNotDevError(`Too many writes to ${collection}`, ERROR_CODES.RATE_LIMIT_EXCEEDED, { details: where });
  if (code === '23514' || code === '22P02') {
    return new DoNotDevError(`${collection}: ${error.message}`, ERROR_CODES.INVALID_ARGUMENT, { details: where });
  }
  return new DoNotDevError(`Failed to ${op} ${collection}: ${error.message}`, ERROR_CODES.INTERNAL);
}

/**
 * The rate limit of one operation on an entity: its `security.rateLimit` (`reads` for a
 * read, `writes` otherwise, over `windowSeconds`, default 60), else the framework default.
 *
 * @param entity - The entity
 * @param op - The operation
 * @returns The limit, per caller (account, else client IP)
 *
 * @version 0.1.0
 * @since 0.6.0
 */
export function rateLimitOf(entity: AnyEntity, op: CrudOperation): RateLimitConfig {
  const fallback = DEFAULT_RATE_LIMITS[op] ?? DEFAULT_RATE_LIMITS.api;
  const own = entity.security?.rateLimit;
  const max = op === 'read' ? own?.reads : own?.writes;
  if (!fallback) throw new DoNotDevError(`No default rate limit for ${op}`, 'internal');
  return max === undefined
    ? fallback
    : { maxAttempts: max, windowMs: (own?.windowSeconds ?? 60) * 1000, blockDurationMs: fallback.blockDurationMs };
}
