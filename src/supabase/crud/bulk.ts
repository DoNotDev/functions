/**
 * @fileoverview Supabase bulk CRUD function, as its caller
 * @description Thin Supabase adapter on the shared `executeBulk` orchestrator (validation with
 *   the entity's schemas for the caller (CRUD rule 9), collisions, metadata, audit). Runs as the caller (`asCaller`): the
 *   stored rows of the updated ids are read with its client, and the one transaction is the
 *   `crud_bulk` RPC called with its token (SECURITY INVOKER), so the database's policies,
 *   grants and write claim decide every row, as for a single write. Before it: MFA
 *   (`security.requireMfa`) and PII encryption of each row. `crud_bulk` re-checks each updated
 *   row's status under lock (`p_expected_statuses`); a changed status rejects the whole bulk
 *   (`unavailable`, nothing written). An entity with per-row fields (`<table>__private`) has no
 *   bulk: its rows are written one by one (`create_`, `update_`). A delete follows the single one
 *   (`removalColumnsOf`): a soft delete for an entity with owners or a tenant scope. The hard-deleted rows' files are
 *   removed after the transaction, as the caller (`removeDeletedRowFiles`: a failure is logged).
 *   `crud_bulk` is `CRUD_BULK_SQL` (`./bulkSql.ts`), applied by `dn deploy` with the rest of the
 *   framework server SQL.
 *
 * @version 0.3.0
 * @since 0.6.0
 * @author AMBROISE PARK Consulting
 */

import {
  assertNotView,
  BulkCollisionError,
  BulkRequestSchema,
  describeEntity,
  DoNotDevError,
  ERROR_CODES,
  statusOf,
} from '@donotdev/core/server';
import type { AnyEntity, BulkRequest, BulkResponse } from '@donotdev/core/server';

import { crudFunction } from './handler.js';
import type { CrudFunctionOptions } from './handler.js';
import { crudTargetOf, databaseError, rowOf, selectOf } from './rows.js';
import { assertMfa, removalColumnsOf, removeDeletedRowFiles } from './write.js';
import { executeBulk } from '../../shared/crud/bulkCore.js';
import { uploadFieldsOf } from '../../shared/crud/rowFiles.js';
import { lowercaseUniqueKeys } from '../../shared/crud/uniqueKeys.js';

/**
 * SQLSTATE `crud_bulk` raises when an updated row's status is not the one read before the RPC
 * (custom `PT409`): the bulk was validated against a stale status, nothing is written.
 */
const STATUS_CHANGED_SQLSTATE = 'PT409';

/** Request payload accepted by the bulk handler — mirrors {@link BulkRequestSchema}. */
export type BulkEntityRequest = BulkRequest;

/**
 * Who may write which row is the database's on Supabase: no bucket is closed here (the shared
 * orchestrator's per-bucket role check passes every caller).
 */
const DATABASE_DECIDES = { create: 'guest', read: 'guest', update: 'guest', delete: 'guest' } as const;

/** Client-sent timestamps dropped (triggers own them). */
function withoutTimestamps(row: Record<string, unknown>): Record<string, unknown> {
   
  const { createdAt, updatedAt, created_at, updated_at, ...rest } = row;
  return rest;
}

/**
 * Creates the `bulk_<collection>` function of an entity: inserts, updates and deletes in one
 * transaction, as the caller.
 *
 * @param entity - The entity
 * @param options - The app's security context (PII)
 * @returns A `(req: Request) => Promise<Response>` handler for `Deno.serve`
 * @throws {DoNotDevError} `internal` at creation for an entity with PII fields and no security context
 *
 * @version 0.3.0
 * @since 0.6.0
 */
export function createSupabaseBulkEntity(entity: AnyEntity, options: CrudFunctionOptions = {}) {
  const target = crudTargetOf(entity, options.security);
  const { collection, schemas, mapper } = target;
  const hasUploads = uploadFieldsOf(entity).length > 0;
  const seal = (values: Record<string, unknown>): Record<string, unknown> => {
    const row = lowercaseUniqueKeys(values, entity.uniqueKeys ?? []);
    return target.security && target.piiFields.length > 0 ? target.security.encryptPii(row, [...target.piiFields]) : row;
  };

  return crudFunction(target, 'create', `bulk_${collection}`, BulkRequestSchema, async (data: BulkEntityRequest, actor): Promise<BulkResponse> => {
    assertNotView(entity, 'bulk');
    if (target.privateFields.length > 0) {
      throw new DoNotDevError(`${collection} has per-row fields: write its rows one by one`, ERROR_CODES.UNIMPLEMENTED);
    }
    assertMfa(target, actor.caller);
    const { uid } = actor.caller;
    const author = uid && !actor.caller.visitor ? uid : null;
    const expectedStatuses: Record<string, string | null> = {};
    try {
      return await executeBulk({
        collection,
        ops: data,
        createSchema: schemas.create,
        draftCreateSchema: schemas.draft,
        updateSchema: schemas.update,
        access: DATABASE_DECIDES,
        fieldRules: describeEntity(entity),
        caller: actor.caller,
        readStored: async (ids) => {
          const { data: rows, error } = await actor.db.from(collection).select(selectOf(target, actor.caller)).in('id', [...ids]);
          if (error) throw databaseError(error, target, 'read');
          const stored = new Map<string, Record<string, unknown>>();
          for (const raw of (rows ?? []) as unknown as Record<string, unknown>[]) {
            const row = rowOf(target, raw);
            stored.set(String(row.id), row);
            expectedStatuses[String(row.id)] = statusOf(row);
          }
          return stored;
        },
        stampInsertMetadata: (row) => mapper.toBackendKeys(seal(withoutTimestamps(row))),
        stampUpdateMetadata: (patch) => {
           
          const { id: _id, ...rest } = withoutTimestamps(patch);
          return mapper.toBackendKeys(seal(rest));
        },
        transact: async ({ inserts, updates, deletes }) => {
          const removals = deletes.flatMap((id) => {
            const patch = removalColumnsOf(target, id);
            return patch ? [{ id, patch }] : [];
          });
          const soft = new Set(removals.map(({ id }) => id));
          if (soft.size > 0) {
            const { data: rows, error } = await actor.db.from(collection).select('id, status').in('id', [...soft]);
            if (error) throw databaseError(error, target, 'read');
            for (const row of (rows ?? []) as { id: string; status: string | null }[]) expectedStatuses[row.id] = row.status;
            if ([...soft].some((id) => !(id in expectedStatuses))) {
              throw databaseError({ code: 'PGRST116', message: 'no row' }, target, 'delete');
            }
          }
          let deleting: Record<string, unknown>[] = [];
          if (deletes.length > soft.size && hasUploads) {
            const { data: rows, error } = await actor.db.from(collection).select(selectOf(target, actor.caller)).in('id', [...deletes]);
            if (error) throw databaseError(error, target, 'read');
            deleting = ((rows ?? []) as unknown as Record<string, unknown>[]).map((raw) => rowOf(target, raw));
          }
          const { data: result, error } = await actor.db.rpc('crud_bulk', {
            p_collection: collection,
            p_inserts: inserts.map((i) => i.row),
            p_updates: [...updates.map((u) => ({ id: u.id, patch: u.patch })), ...removals],
            p_deletes: soft.size > 0 ? [] : deletes,
            p_expected_statuses: expectedStatuses,
          });
          if (error?.code === STATUS_CHANGED_SQLSTATE) {
            throw new DoNotDevError(`Bulk rejected, nothing written: ${error.message}. Reload and retry.`, 'unavailable');
          }
          if (error) throw databaseError(error, target, 'bulk');
          const raw = (result ?? {}) as Record<string, unknown>;
          const ids = (camel: string, snake: string): string[] =>
            Array.isArray(raw[camel]) ? (raw[camel] as string[]) : Array.isArray(raw[snake]) ? (raw[snake] as string[]) : [];
          const deletedIds = ids('deletedIds', 'deleted_ids');
          const writtenIds = ids('updatedIds', 'updated_ids');
          const deleted = new Set(deletedIds);
          await removeDeletedRowFiles(target, actor, deleting.filter((row) => deleted.has(String(row.id))));
          return {
            insertedIds: ids('insertedIds', 'inserted_ids'),
            updatedIds: writtenIds.filter((id) => !soft.has(id)),
            deletedIds: [...deletedIds, ...writtenIds.filter((id) => soft.has(id))],
          };
        },
        audit: (event, { counts }) => {
          if (!target.security || entity.security?.auditLog === false) return;
          void target.security.audit({
            type: 'crud.bulk',
            collection,
            ...(author ? { userId: author } : {}),
            metadata: { event, inserts: counts.inserts, updates: counts.updates, deletes: counts.deletes },
          });
        },
      });
    } catch (err) {
      if (err instanceof BulkCollisionError) {
        throw new DoNotDevError(err.message, 'invalid-argument', {
          details: { collidingIds: err.collidingIds, where: err.where },
        });
      }
      throw err;
    }
  });
}
