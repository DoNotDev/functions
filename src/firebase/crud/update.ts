/**
 * @fileoverview Generic function to update an entity.
 * @description Provides a reusable implementation for updating documents in Firestore with validation.
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */

import type {
  CallableFunction,
  CallableRequest,
} from 'firebase-functions/v2/https';
import * as v from 'valibot';

import {
  assertCanWrite,
  createSchemas,
  IDEMPOTENCY_KEY_HEADER,
  prepareUpdate,
  writeSchemasFor,
} from '@donotdev/core/server';
import type { Caller, Entity, UserRole } from '@donotdev/core/server';
import { getFirebaseAdminFirestore } from '@donotdev/firebase/server';

import { findUniqueKeyMatch, uniqueKeysOf } from './uniqueKeys.js';
import { entityOf, visibleRow, writeDescriptorOf } from '../../shared/crud/access.js';
import { lowercaseUniqueKeys } from '../../shared/crud/uniqueKeys.js';
import { assertStoredRow, writtenOf } from '../../shared/crud/written.js';
import { firestoreIdempotencyKeys } from '../../shared/idempotency/firestore.js';
import {
  idempotent,
  readIdempotencyKey,
} from '../../shared/idempotency/index.js';
import { updateMetadata } from '../../shared/index.js';
import {
  prepareForFirestore,
  transformFirestoreData,
} from '../../shared/index.js';
import { DoNotDevError } from '../../shared/utils.js';
import { createBaseFunction } from '../baseFunction.js';
import { CRUD_CONFIG } from '../config/constants.js';

export type UpdateEntityRequest = {
  id: string;
  payload: Record<string, unknown>;
  idempotencyKey?: string;
};

/**
 * Generic business logic for updating entities
 * Base function handles: validation, auth, rate limiting, monitoring
 *
 * Status rule: `prepareUpdate` (core/schemas crud/update). An update
 * entering a visible status (`updateCheck`, e.g. a draft published) is checked
 * whole: the merged document against the update schema (`validateWholeDocument`). The
 * parse output of the sent keys is written, never the raw payload. A required field the
 * caller does not supply is neither demanded by the whole check nor refused empty (CRUD rule 9,
 * `writeSchemasFor` on the stored row). Firestore has no database `required` check, so the
 * updated row (the stored row with the written values) must hold every required field outside
 * a status that may hold an incomplete row (`assertStoredRow`, the twin of the Supabase CHECK): `invalid-argument`
 * otherwise.
 *
 * Write check (`assertCanWrite`, core/schemas crud/access; the admin SDK bypasses the
 * database rules, so this is the only enforcement): the caller's role reaches
 * `access.update`; below admin the caller owns the stored row (`access.owners`); every sent
 * field that changes follows its `editable` rule on update. Refused with
 * `permission-denied`, `details { collection, op, reason, field?, rule? }`.
 *
 * The returned document (and the one an idempotent replay stores) holds the fields the
 * caller's role sees (`visibleRow`, rule 9: `visibility`, `owner` fields on the caller's own
 * document), as a get returns it.
 *
 * @param collection - The Firestore collection name
 * @param documentSchema - The update schema: validates `{ ...payload, id }` of a non-draft update (the whole merged document when it enters a visible status)
 * @param draftDocumentSchema - The draft schema: validates the merged document of a draft
 * @param entity - Entity whose access and editable rules are checked; else the one registered for the collection (none: throws at creation)
 * @returns The callable logic (exported for unit tests)
 * @throws {DoNotDevError} `internal` at creation when no entity is passed nor registered
 *
 * @version 0.2.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
export function updateEntityLogicFactory(
  collection: string,
  documentSchema: v.GenericSchema,
  draftDocumentSchema: v.GenericSchema,
  entity?: Entity
) {
  const descriptor = writeDescriptorOf(collection, entity);
  const resolved = entityOf(collection, entity);
  // why: the update schema carries the write rules; the visibility masking reads the read schema
  const readSchema = createSchemas(resolved).get;
  return async function updateEntityLogic(
    data: UpdateEntityRequest,
    context: {
      uid: string;
      userRole: UserRole;
      caller: Caller;
      request: CallableRequest<UpdateEntityRequest>;
    }
  ) {
    const { id, payload } = data;
    const { uid, caller } = context;

    const key = readIdempotencyKey(context.request.rawRequest.get(IDEMPOTENCY_KEY_HEADER), data);
    const scope = { caller: uid, operation: `update_${collection}`, key, input: { id, payload } };
    return idempotent(firestoreIdempotencyKeys(), scope, async () => {
      const db = getFirebaseAdminFirestore();
      const docRef = db.collection(collection).doc(id);

      const doc = await docRef.get();
      const storedData = doc.data();
      if (!doc.exists || storedData === undefined) {
        throw new DoNotDevError('Entity not found', 'not-found');
      }

      const currentData = transformFirestoreData(storedData);
      const mergedData = { ...currentData, ...payload };

      assertCanWrite(descriptor, {
        op: 'update',
        caller,
        values: payload,
        stored: currentData,
      });

      const prepared = prepareUpdate(
        writeSchemasFor({ draft: draftDocumentSchema, update: documentSchema }, descriptor, {
          op: 'update',
          caller,
          values: payload,
          stored: currentData,
        }),
        { id, patch: payload, stored: currentData }
      );
      const isDraft = prepared.schemaKey === 'draft';

      const uniqueKeys = uniqueKeysOf(documentSchema);
      await findUniqueKeyMatch(collection, uniqueKeys, mergedData, {
        isDraft,
        update: { id, patch: payload },
      });

      const written = writtenOf(prepared, collection, 'update');
      assertStoredRow(descriptor, { ...currentData, ...written }, collection, 'update');

      const updateData = {
        ...prepareForFirestore(lowercaseUniqueKeys(written, uniqueKeys)),
        ...updateMetadata(uid),
      };

      await docRef.update(updateData);

      const updatedDoc = await docRef.get();

      const result = transformFirestoreData({
        id: updatedDoc.id,
        ...updatedDoc.data(),
      });

      return {
        ...visibleRow(result, readSchema, caller),
        id: updatedDoc.id,
      };
    });
  };
}

/**
 * Generic function to update entities in any Firestore collection
 * @param collection - The Firestore collection name
 * @param documentSchema - The update schema (`createSchemas(entity).update`): validates what a non-draft update writes
 * @param draftDocumentSchema - The draft schema (`createSchemas(entity).draft`): validates the resulting document of a draft
 * @param requiredRole - Minimum role required for this operation
 * @param customSchema - Optional custom request schema
 * @param entity - Entity whose access and editable rules are checked; else the one registered for the collection (none: throws at creation)
 * @returns Firebase callable function
 * @throws {DoNotDevError} `internal` at creation when no entity is passed nor registered
 */
export const updateEntity = (
  collection: string,
  documentSchema: v.BaseSchema<unknown, unknown, v.BaseIssue<unknown>>,
  draftDocumentSchema: v.BaseSchema<unknown, unknown, v.BaseIssue<unknown>>,
  requiredRole: UserRole,
  customSchema?: v.BaseSchema<unknown, UpdateEntityRequest, v.BaseIssue<unknown>>,
  entity?: Entity
): CallableFunction<UpdateEntityRequest, Promise<unknown>> => {
  const requestSchema =
    customSchema ||
    v.object({
      id: v.pipe(v.string(), v.minLength(1)),
      payload: v.record(v.string(), v.unknown()),
      idempotencyKey: v.optional(v.string()),
    });

  return createBaseFunction(
    CRUD_CONFIG,
    requestSchema,
    'update_entity',
    updateEntityLogicFactory(
      collection,
      documentSchema,
      draftDocumentSchema,
      entity
    ),
    requiredRole
  );
};
