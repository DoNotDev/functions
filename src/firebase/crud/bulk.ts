// packages/functions/src/firebase/crud/bulk.ts

/**
 * @fileoverview Firebase bulk CRUD handler.
 * @description Thin Firestore adapter on top of the shared `executeBulk`
 *   orchestrator. Assembles a firebase-admin `runTransaction` as the
 *   target-specific `transact` callback and keeps the wire contract
 *   frozen: one HTTP round-trip, one transaction, one audit line, one
 *   rate-limit hit. Validation + collision + per-bucket ACL + metadata
 *   stamping all live in {@link executeBulk}.
 *
 * @version 0.2.0
 * @since 0.2.0
 * @author AMBROISE PARK Consulting
 */

import { logger } from 'firebase-functions/v2';
import type {
  CallableFunction,
  CallableRequest,
} from 'firebase-functions/v2/https';
import type * as v from 'valibot';

import { BulkRequestSchema } from '@donotdev/core/server';
import type {
  BulkRequest,
  BulkResponse,
  Caller,
  Entity,
  EntityAccessConfig,
  UserRole,
} from '@donotdev/core/server';
import { getFirebaseAdminFirestore } from '@donotdev/firebase/server';

import {
  createMetadata,
  executeBulk,
  prepareForFirestore,
  transformFirestoreData,
  updateMetadata,
} from '../../shared/index.js';
import { entityOf, writeDescriptorOf } from '../../shared/crud/access.js';
import { createBaseFunction } from '../baseFunction.js';
import { CRUD_CONFIG } from '../config/constants.js';
import { removeDeletedRowFiles, storesFiles } from './rowFiles.js';

/**
 * Request type for the bulk endpoint. Identical to the wire schema; kept as a
 * named alias for parity with `CreateEntityRequest`, `UpdateEntityRequest`, etc.
 */
export type BulkEntityRequest = BulkRequest;

/**
 * Per-operation audiences (an entity's `access.create` / `update` / `delete`), checked per
 * bucket for the caller (`executeBulk`) so a request mixing op kinds is refused on the one
 * that fails (e.g. only the delete bucket).
 */
type BulkAccess = Pick<EntityAccessConfig, 'create' | 'update' | 'delete'>;

/**
 * Build the business-logic function consumed by {@link createBaseFunction}.
 *
 * Exported for unit testing only — the public entry is {@link bulkEntity}
 * which wraps this factory with auth, role, rate-limit, and schema
 * validation at the transport boundary.
 *
 * The logic itself is a pure delegation to {@link executeBulk}; the only
 * Firestore-specific code lives inside the `transact` closure which issues
 * `tx.set / tx.update / tx.delete` on pre-minted `doc()` references.
 *
 * Write check (`assertCanWrite` rules, core/schemas crud/access; the admin SDK bypasses the
 * database rules, so this is the only enforcement): every row is checked (insert as create,
 * update as update against its stored row, delete as delete against its stored row below
 * admin). The bulk is atomic and its response carries ids only, so the first refused row
 * rejects the whole request, nothing written: `permission-denied`,
 * `details { collection, op, reason, field?, rule? }`, message prefixed by the row
 * (`inserts[i]`, `updates[i]`, `deletes[i]`). After the transaction, the deleted rows' files
 * the caller may remove are removed (`removeDeletedRowFiles`, rowFiles.ts; a failure is logged).
 *
 * @internal
 *
 * @example
 * ```typescript
 * const logic = bulkEntityLogicFactory('cars', createSchema, updateSchema, {
 *   create: 'user', update: 'user', delete: 'admin',
 * });
 * await logic({ inserts: [{ name: 'a' }] }, { uid: 'u', userRole: 'user', caller, request: req });
 * ```
 *
 * @version 0.2.0
 * @since 0.2.0
 */
export function bulkEntityLogicFactory(
  collection: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- why: accepts schemas of any output type; v.GenericSchema would make InferOutput unknown for callers (breaking)
  createSchema: v.BaseSchema<unknown, any, v.BaseIssue<unknown>>,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- why: accepts schemas of any output type; v.GenericSchema would make InferOutput unknown for callers (breaking)
  draftCreateSchema: v.BaseSchema<unknown, any, v.BaseIssue<unknown>>,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- why: accepts schemas of any output type; v.GenericSchema would make InferOutput unknown for callers (breaking)
  updateSchema: v.BaseSchema<unknown, any, v.BaseIssue<unknown>>,
  access: BulkAccess,
  entity?: Entity
) {
  const target = entityOf(collection, entity);
  const descriptor = writeDescriptorOf(collection, target);
  return async function bulkEntityLogic(
    data: BulkEntityRequest,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- why: request data is validated by the bulk schema before use; the callable payload type is erased here
    context: { uid: string; userRole: UserRole; caller: Caller; request: CallableRequest<any> }
  ): Promise<BulkResponse> {
    const { uid, caller } = context;

    // `getFirebaseAdminFirestore()` / `.collection()` are lazy — resolved only
    // when a populated bucket forces `executeBulk` past its empty
    // short-circuit. Keeps the no-op bulk contract free of DB touches.
    let cachedCollectionRef: ReturnType<
      ReturnType<typeof getFirebaseAdminFirestore>['collection']
    > | null = null;
    const col = () => {
      if (!cachedCollectionRef) {
        cachedCollectionRef =
          getFirebaseAdminFirestore().collection(collection);
      }
      return cachedCollectionRef;
    };

    return executeBulk({
      collection,
      ops: data,
      createSchema,
      draftCreateSchema,
      updateSchema,
      access,
      descriptor,
      caller,
      // Mint ids via Firestore's `doc()` — gives us stable ids across retry
      // of the transaction callback (Firestore may run it more than once).
      // Stored rows of the updated ids: their status decides each patch's schema.
      readStored: async (ids) => {
        const snapshots = await getFirebaseAdminFirestore().getAll(
          ...ids.map((id) => col().doc(id))
        );
        const rows = new Map<string, Record<string, unknown>>();
        for (const snapshot of snapshots) {
          if (snapshot.exists) {
            rows.set(
              snapshot.id,
              transformFirestoreData(snapshot.data() as Record<string, unknown>)
            );
          }
        }
        return rows;
      },
      mintInsertId: () => col().doc().id,
      // The row carries its status: the CRUD create rules set it (prepareCreate).
      stampInsertMetadata: (row, creatorUid) => ({
        ...prepareForFirestore(row),
        ...createMetadata(creatorUid),
      }),
      stampUpdateMetadata: (patch, editorUid) => ({
        ...prepareForFirestore(patch),
        ...updateMetadata(editorUid),
      }),
      transact: async ({ inserts, updates, deletes }) => {
        const collectionRef = col();
        // The deleted rows' files are not keyed by the row: read them before they go (rowFiles.ts)
        const deleting: Record<string, unknown>[] = [];
        if (deletes.length > 0 && storesFiles(target)) {
          const snapshots = await getFirebaseAdminFirestore().getAll(...deletes.map((id) => collectionRef.doc(id)));
          for (const snapshot of snapshots) {
            if (snapshot.exists) {
              deleting.push({ ...transformFirestoreData(snapshot.data() as Record<string, unknown>), id: snapshot.id });
            }
          }
        }
        const result = await getFirebaseAdminFirestore().runTransaction(async (tx) => {
          const insertedIds: string[] = [];
          const updatedIds: string[] = [];
          const deletedIds: string[] = [];

          // Writes are issued synchronously on the transaction object — no
          // Promise.all — so Firestore sees a deterministic op sequence.
          for (const { id, row } of inserts) {
            tx.set(collectionRef.doc(id), row);
            insertedIds.push(id);
          }
          for (const { id, patch } of updates) {
            tx.update(collectionRef.doc(id), patch);
            updatedIds.push(id);
          }
          for (const id of deletes) {
            tx.delete(collectionRef.doc(id));
            deletedIds.push(id);
          }

          return { insertedIds, updatedIds, deletedIds };
        });
        await removeDeletedRowFiles(target, deleting, caller);
        return result;
      },
      audit: (event, { counts }) => {
        logger.info(event, {
          uid,
          collection,
          inserts: counts.inserts,
          updates: counts.updates,
          deletes: counts.deletes,
        });
      },
    });
  };
}

/**
 * Generic function to perform transactional bulk CRUD in any Firestore
 * collection. Auto-registered as `bulk_${collection}` by
 * {@link createCrudFunctions}.
 *
 * **Atomicity contract** — all inserts / updates / deletes succeed or none
 * do. On any failure the entire Firestore transaction is rolled back and the
 * error is surfaced to the caller via `DoNotDevError`.
 *
 * **One of everything** — one HTTP round-trip, one transaction, one audit
 * entry (`crud.bulk.${collection}` with counts), one rate-limit hit (at
 * `createBaseFunction` entry). Collisions and schema validation fail *before*
 * the transaction is opened.
 *
 * @param collection - The Firestore collection name.
 * @param createSchema - Valibot schema to validate each insert payload.
 * @param updateSchema - Valibot schema to validate each update patch.
 * @param access - Audiences split per op kind (`access.create` / `update` / `delete`).
 * @param entity - Entity whose access and editable rules are checked; else the one registered for the collection (none: throws at creation)
 * @returns Firebase callable function returning a `BulkResponse`.
 * @throws {DoNotDevError} `internal` at creation when no entity is passed nor registered
 *
 * @throws {BulkCollisionError} When the same id appears in `updates`+`deletes`
 *   or `inserts`+`updates`. No writes are attempted.
 * @throws {DoNotDevError} `permission-denied` when the caller lacks the
 *   per-op audience (e.g. includes deletes but has no delete access).
 * @throws {DoNotDevError} `invalid-argument` when any insert fails
 *   `createSchema` or any update patch fails `updateSchema`. Transaction is
 *   not opened.
 *
 * @example
 * ```typescript
 * // Usually wired automatically by createCrudFunctions:
 * import { createCrudFunctions } from '@donotdev/functions/firebase';
 * import * as entities from 'entities';
 *
 * export const crud = createCrudFunctions(entities);
 * // → crud.bulk_cars, crud.bulk_orders, etc.
 *
 * // Manual wiring:
 * import { bulkEntity } from '@donotdev/functions/firebase';
 * import { createSchemas } from '@donotdev/core/server';
 * import { carEntity } from './entities/car';
 *
 * const schemas = createSchemas(carEntity);
 * export const bulk_cars = bulkEntity(
 *   carEntity.collection,
 *   schemas.create,
 *   schemas.update,
 *   carEntity.access,
 * );
 * ```
 *
 * @version 0.2.0
 * @since 0.2.0
 * @author AMBROISE PARK Consulting
 */
export const bulkEntity = (
  collection: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- why: accepts schemas of any output type; v.GenericSchema would make InferOutput unknown for callers (breaking)
  createSchema: v.BaseSchema<unknown, any, v.BaseIssue<unknown>>,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- why: accepts schemas of any output type; v.GenericSchema would make InferOutput unknown for callers (breaking)
  draftCreateSchema: v.BaseSchema<unknown, any, v.BaseIssue<unknown>>,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- why: accepts schemas of any output type; v.GenericSchema would make InferOutput unknown for callers (breaking)
  updateSchema: v.BaseSchema<unknown, any, v.BaseIssue<unknown>>,
  access: BulkAccess,
  entity?: Entity
): CallableFunction<BulkEntityRequest, Promise<BulkResponse>> => {
  // Every caller reaches the handler: the per-bucket audiences (`executeBulk`) refuse, op by
  // op, with a precise permission-denied
  return createBaseFunction(
    CRUD_CONFIG,
    BulkRequestSchema,
    `bulk_${collection}`,
    bulkEntityLogicFactory(
      collection,
      createSchema,
      draftCreateSchema,
      updateSchema,
      access,
      entity
    ),
    'guest'
  );
};
