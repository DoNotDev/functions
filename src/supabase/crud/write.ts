// packages/functions/src/supabase/crud/write.ts

/**
 * @fileoverview The write pipeline of the Supabase CRUD service (E3-B)
 * @description Every create, update and delete, from the CRUD functions, the bulk and the AI
 * entity port, runs here, then writes as its caller (`asCaller`: the minted token carries
 * `dndev_via: 'service'`, the only token the database accepts writes from). In order:
 * 0. View: a read-only view entity (`view`) is never written (`assertNotView`).
 * 1. MFA: a caller at or above `security.requireMfa` needs `aal2` in its token.
 * 2. Validation: the CRUD rules of the entity (`prepareCreate` / `prepareUpdate`: the create,
 *    draft or update schema from `createSchemas`: formats, conditional required, multi-field
 *    rules, the entity's custom `validation.schema`), unique keys; only the parse output is
 *    written. A required field is demanded from the caller only when it may write it
 *    (`writeSchemasFor`, CRUD rule 9: the verified caller, the created or stored row).
 * 3. PII: `security.piiFields` encrypted (`security.encryptPii`).
 * 4. Audit fields: `createdById` / `updatedById` are the database's (`set_audit_fields` stamps
 *    the token's caller); never sent, and no client role is granted them.
 * 5. The write, as the caller: through `<table>__write(op, row)` when the entity has per-row
 *    fields (both tables, one transaction: E2-A), else the data API. Who may write which row
 *    and column is the database's (policies, grants): a refusal is `permission-denied`.
 * 6. Audit log: `security.audit` (`crud.create|update|delete`), unless `security.auditLog` is false.
 * A hard delete then removes the row's files the caller may remove and no other row holds
 * (`removeDeletedRowFiles`, shared/crud/rowFiles.ts: files are keyed by the entity, not the
 * row); a soft delete keeps them.
 * Rate limits are the request gate's (`createSupabaseHandler`, `rateLimitOf`).
 *
 * @version 0.1.0
 * @since 0.6.0
 * @author AMBROISE PARK Consulting
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import {
  assertNotView,
  describeEntity,
  DoNotDevError,
  ERROR_CODES,
  hasRoleAccess,
  prepareCreate,
  prepareRemove,
  prepareUpdate,
  REMOVED_STATUS,
  writeSchemasFor,
} from '@donotdev/core/server';
import type { Caller, UniqueKeyDefinition } from '@donotdev/core/server';

import { removeFilesOfDeletedRows, uploadFieldsOf } from '../../shared/crud/rowFiles.js';
import { writtenOf } from '../../shared/crud/written.js';
import { databaseError, privateTableOf, rowOf, selectOf } from './rows.js';
import { storagePathOfUrl } from './upload.js';
import type { CrudTarget } from './rows.js';

/** Who writes: the caller and its client (`asCaller`). */
export interface WriteActor {
  caller: Caller;
  db: SupabaseClient;
}

/**
 * Refuses a write by a caller at or above the entity's `security.requireMfa` role whose token
 * is not `aal2`.
 *
 * @param target - The entity's target
 * @param caller - The caller
 * @throws {DoNotDevError} `permission-denied`, `details.reason` `mfa`
 *
 * @version 0.1.0
 * @since 0.6.0
 */
export function assertMfa(target: CrudTarget, caller: Caller): void {
  const required = target.entity.security?.requireMfa;
  if (required && hasRoleAccess(caller.role, required) && caller.aal !== 'aal2') {
    throw new DoNotDevError('Multi-factor authentication required', ERROR_CODES.PERMISSION_DENIED, {
      details: { collection: target.collection, reason: 'mfa' },
    });
  }
}

/** Unique keys of the entity (`uniqueKeys`), string values compared lower-case. */
function uniqueKeysOf(target: CrudTarget): readonly UniqueKeyDefinition[] {
  return target.entity.uniqueKeys ?? [];
}

/** The values with each unique key's string fields lower-cased (stored as compared). */
function normalizeUniqueKeys(target: CrudTarget, values: Record<string, unknown>): Record<string, unknown> {
  const out = { ...values };
  for (const key of uniqueKeysOf(target))
    for (const field of key.fields) if (typeof out[field] === 'string') out[field] = (out[field] as string).toLowerCase();
  return out;
}

/**
 * The row (as the caller reads it) already holding one of the unique keys of `values`, or null.
 * The database's unique index is the guarantee (`already-exists` on conflict); this read gives
 * `findOrCreate` its row and a refusal its `existingId`.
 */
async function existingByUniqueKey(
  target: CrudTarget,
  actor: WriteActor,
  values: Record<string, unknown>,
  draft: boolean,
  exceptId: string | null
): Promise<{ key: UniqueKeyDefinition; row: Record<string, unknown> } | null> {
  for (const key of uniqueKeysOf(target)) {
    if (draft && key.skipForDrafts === true) continue;
    if (!key.fields.every((field) => values[field] != null && values[field] !== '')) continue;
    let query = actor.db.from(target.collection).select(selectOf(target, actor.caller));
    for (const field of key.fields) query = query.eq(target.mapper.toBackendField(field), values[field]);
    query = query.neq('status', REMOVED_STATUS);
    if (exceptId !== null) query = query.neq('id', exceptId);
    const { data, error } = await query.limit(1);
    if (error) throw databaseError(error, target, 'read');
    const [found] = (data ?? []) as unknown as Record<string, unknown>[];
    if (found) return { key, row: rowOf(target, found) };
  }
  return null;
}

function duplicate(key: UniqueKeyDefinition, existingId: unknown): DoNotDevError {
  return new DoNotDevError(key.errorMessage || `Duplicate ${key.fields.join(' + ')}`, 'already-exists', {
    details: { fields: key.fields, existingId },
  });
}

/** Values keyed by entity field: PII encrypted, as columns. */
function columnsOf(target: CrudTarget, values: Record<string, unknown>): Record<string, unknown> {
  const sealed =
    target.security && target.piiFields.length > 0 ? target.security.encryptPii(values, [...target.piiFields]) : values;
  return target.mapper.toBackendKeys(sealed);
}

/** The audit log of a write, unless the entity turns it off. */
async function audit(target: CrudTarget, caller: Caller, type: 'crud.create' | 'crud.update' | 'crud.delete', docId: string): Promise<void> {
  if (!target.security || target.entity.security?.auditLog === false) return;
  await target.security.audit({
    type,
    collection: target.collection,
    docId,
    ...(caller.uid ? { userId: caller.uid } : {}),
    ...(caller.visitor ? { metadata: { visitorId: caller.visitor.visitorId, tenantId: caller.visitor.tenantId } } : {}),
  });
}

/**
 * Reads one row as the caller (every field it sees), or null when missing or hidden from it.
 *
 * @param target - The entity's target
 * @param actor - The caller and its client
 * @param id - The row id
 * @returns The row (entity field names), or null
 * @throws {DoNotDevError} On a database error
 *
 * @version 0.1.0
 * @since 0.6.0
 */
export async function readRow(target: CrudTarget, actor: WriteActor, id: string): Promise<Record<string, unknown> | null> {
  const { data, error } = await actor.db.from(target.collection).select(selectOf(target, actor.caller)).eq('id', id).maybeSingle();
  if (error) throw databaseError(error, target, 'read');
  return data ? rowOf(target, data as unknown as Record<string, unknown>) : null;
}

/**
 * Writes one row as the caller: `<table>__write(op, row)` for an entity with per-row fields,
 * else the data API. An update or delete that matched no row for the caller (its policies
 * hide the row or refuse the write) is `permission-denied`.
 */
async function writeAs(
  target: CrudTarget,
  actor: WriteActor,
  op: 'insert' | 'update' | 'delete',
  id: string,
  columns: Record<string, unknown>
): Promise<void> {
  // A delete goes through the main table: the private row follows (ON DELETE CASCADE)
  if (target.privateFields.length > 0 && op !== 'delete') {
    const { error } = await actor.db.rpc(`${target.collection}__write`, {
      op: op === 'insert' ? 'create' : 'update',
      row: { ...columns, id },
    });
    if (error) throw databaseError(error, target, op);
    return;
  }
  const table = actor.db.from(target.collection);
  if (op === 'insert') {
    const { error } = await table.insert({ ...columns, id });
    if (error) throw databaseError(error, target, op);
    return;
  }
  const { data, error } = await (op === 'update' ? table.update(columns) : table.delete()).eq('id', id).select('id');
  if (error) throw databaseError(error, target, op);
  if (!data || data.length === 0) throw databaseError({ code: 'PGRST116', message: 'no row' }, target, op);
}

/**
 * Creates a row (steps 1-6 of the file header). A unique key with `findOrCreate` returns the
 * row already holding it. The id is minted here unless the payload brings a string one.
 *
 * @param target - The entity's target
 * @param actor - The caller and its client
 * @param payload - The sent fields (entity field names)
 * @returns The row as the caller reads it back (the written values when it may not read it)
 * @throws {DoNotDevError} `permission-denied` (MFA, or the database refused), `invalid-argument` (validation), `already-exists`, `internal`
 *
 * @version 0.1.0
 * @since 0.6.0
 */
export async function createRow(
  target: CrudTarget,
  actor: WriteActor,
  payload: Record<string, unknown>
): Promise<Record<string, unknown>> {
  assertNotView(target.entity, 'create');
  assertMfa(target, actor.caller);
  const values = normalizeUniqueKeys(target, payload);
  const schemas = writeSchemasFor(target.schemas, describeEntity(target.entity), { op: 'create', caller: actor.caller, values });
  const prepared = prepareCreate(schemas, values);
  const found = await existingByUniqueKey(target, actor, values, prepared.schemaKey === 'draft', null);
  if (found) {
    if (found.key.findOrCreate) return found.row;
    throw duplicate(found.key, found.row.id);
  }
  const written = writtenOf(prepared, target.collection, 'create');
  const id = typeof payload.id === 'string' && payload.id ? payload.id : crypto.randomUUID();
  await writeAs(target, actor, 'insert', id, columnsOf(target, written));
  await audit(target, actor.caller, 'crud.create', id);
  // a caller may create what it may not read (a guest's contact form): the written values then
  return (await readRow(target, actor, id)) ?? { ...written, id };
}

/**
 * Updates a row (steps 1-6 of the file header): the stored row, read as the caller, gives the
 * patch its schema (its status; a published draft is validated whole).
 *
 * @param target - The entity's target
 * @param actor - The caller and its client
 * @param id - The row id
 * @param patch - The sent fields (entity field names)
 * @returns The row as the caller reads it back
 * @throws {DoNotDevError} `not-found` (missing or hidden from the caller), `permission-denied`, `invalid-argument`, `already-exists`, `internal`
 *
 * @version 0.1.0
 * @since 0.6.0
 */
export async function updateRow(
  target: CrudTarget,
  actor: WriteActor,
  id: string,
  patch: Record<string, unknown>
): Promise<Record<string, unknown>> {
  assertNotView(target.entity, 'update');
  assertMfa(target, actor.caller);
  const stored = await readRow(target, actor, id);
  if (!stored) throw new DoNotDevError('Entity not found', ERROR_CODES.NOT_FOUND);
  const values = normalizeUniqueKeys(target, patch);
  const schemas = writeSchemasFor(target.schemas, describeEntity(target.entity), { op: 'update', caller: actor.caller, values, stored });
  const prepared = prepareUpdate(schemas, { id, patch: values, stored });
  const merged = { ...stored, ...values };
  if (uniqueKeysOf(target).some((key) => key.fields.some((field) => field in values))) {
    const found = await existingByUniqueKey(target, actor, merged, prepared.schemaKey === 'draft', id);
    if (found) throw duplicate(found.key, found.row.id);
  }
  const written = writtenOf(prepared, target.collection, 'update');
  await writeAs(target, actor, 'update', id, columnsOf(target, written));
  await audit(target, actor.caller, 'crud.update', id);
  return (await readRow(target, actor, id)) ?? { ...stored, ...written, id };
}

/**
 * Deletes a row as the caller. An entity with owners or a tenant scope is soft-deleted (CRUD
 * rule 3, `prepareRemove`: a checked update, never a delete event other subscribers see: A3),
 * its files kept; any other is deleted, then its files removed (`removeDeletedRowFiles`: read
 * before the delete, removed as the caller, a failure logged without failing the delete).
 *
 * @param target - The entity's target
 * @param actor - The caller and its client
 * @param id - The row id
 * @throws {DoNotDevError} `permission-denied` (MFA, or the database refused), `failed-precondition` (a row references it), `internal`
 *
 * @version 0.1.0
 * @since 0.6.0
 */
export async function deleteRow(target: CrudTarget, actor: WriteActor, id: string): Promise<void> {
  assertNotView(target.entity, 'delete');
  assertMfa(target, actor.caller);
  if (target.entity.ownership || target.entity.scope) {
    const written = writtenOf(prepareRemove(target.schemas, id), target.collection, 'remove');
    await writeAs(target, actor, 'update', id, columnsOf(target, written));
  } else {
    // The row's files are not keyed by the row: read them before it goes (rowFiles.ts)
    const stored = uploadFieldsOf(target.entity).length > 0 ? await readRow(target, actor, id) : null;
    await writeAs(target, actor, 'delete', id, {});
    if (stored) await removeDeletedRowFiles(target, actor, [stored]);
  }
  await audit(target, actor.caller, 'crud.delete', id);
}

/** Rows per reference query: each element is a JSON filter in the request URL. */
const HOLDERS_CHUNK = 20;

/** A PostgREST `or` value: double-quoted, `\` and `"` escaped (JSON holds `,` `:` `"`). */
function orValue(json: string): string {
  return `"${json.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * Removes the files of hard-deleted rows (`removeFilesOfDeletedRows`, shared/crud/rowFiles.ts):
 * the files the caller may remove that no remaining row of the collection holds (JSON
 * containment of the deleted values, read as the caller), removed as the caller (the bucket's
 * storage policies decide too). Call it after the delete; a failure is logged, never thrown.
 *
 * @param target - The rows' entity target
 * @param actor - The caller and its client
 * @param rows - The rows as read before the delete
 *
 * @version 0.1.0
 * @since 0.6.0
 */
export async function removeDeletedRowFiles(
  target: CrudTarget,
  actor: WriteActor,
  rows: readonly Record<string, unknown>[]
): Promise<void> {
  await removeFilesOfDeletedRows(target.entity, rows, actor.caller, {
    pathOfUrl: storagePathOfUrl,
    findHolders: async (field, many, elements) => {
      const column = target.mapper.toBackendField(field);
      const values: unknown[] = [];
      for (let at = 0; at < elements.length; at += HOLDERS_CHUNK) {
        const filter = elements
          .slice(at, at + HOLDERS_CHUNK)
          .map((element) => `${column}.cs.${orValue(JSON.stringify(many ? [element] : element))}`)
          .join(',');
        const { data, error } = await actor.db.from(target.collection).select(column).or(filter);
        if (error) throw databaseError(error, target, 'read');
        for (const row of (data ?? []) as unknown as Record<string, unknown>[]) values.push(row[column]);
      }
      return values;
    },
    remove: async (bucket, paths) => {
      const { error } = await actor.db.storage.from(bucket).remove([...paths]);
      if (error) throw error;
    },
  });
}
