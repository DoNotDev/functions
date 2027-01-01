/**
 * @fileoverview Generic function to delete an entity.
 * @description Provides a reusable implementation for deleting documents in Firestore.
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

import { assertCanWrite, isAdminCaller } from '@donotdev/core/server';
import type { Caller, Entity, UserRole } from '@donotdev/core/server';
import { getFirebaseAdminFirestore } from '@donotdev/firebase/server';

import { removeDeletedRowFiles, storesFiles } from './rowFiles.js';
import { entityOf, writeDescriptorOf } from '../../shared/crud/access.js';
import { transformFirestoreData } from '../../shared/index.js';
import { DoNotDevError } from '../../shared/utils.js';
import { createBaseFunction } from '../baseFunction.js';
import { CRUD_CONFIG } from '../config/constants.js';

export type DeleteEntityRequest = { id: string };

/**
 * Generic business logic for deleting entities
 * Base function handles: validation, auth, rate limiting, monitoring
 *
 * Write check (`assertCanWrite`, core/schemas crud/access; the admin SDK bypasses the
 * database rules, so this is the only enforcement): the caller's role reaches
 * `access.delete`; below admin the caller owns the stored row (`access.owners`; the document
 * is read first, `not-found` when missing; admins skip that read unless the entity stores
 * files). Refused with `permission-denied`, `details { collection, op, reason, field?, rule? }`.
 * After the delete, the row's files the caller may remove are removed (`removeDeletedRowFiles`,
 * rowFiles.ts); a failure is logged, never failing the delete.
 *
 * @param collection - The Firestore collection name
 * @param entity - Entity whose access and editable rules are checked; else the one registered for the collection (none: throws at creation)
 * @throws {DoNotDevError} `internal` at creation when no entity is passed nor registered
 *
 * @version 0.2.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
export function deleteEntityLogicFactory(collection: string, entity?: Entity) {
  const target = entityOf(collection, entity);
  const descriptor = writeDescriptorOf(collection, target);
  return async function deleteEntityLogic(
    data: DeleteEntityRequest,
    context: {
      uid: string;
      userRole: UserRole;
      caller: Caller;
      request: CallableRequest<DeleteEntityRequest>;
    }
  ) {
    const { id } = data;
    const { caller } = context;
    const db = getFirebaseAdminFirestore();

    let stored: Record<string, unknown> | undefined;
    const admin = isAdminCaller(caller);
    if (!admin || storesFiles(target)) {
      const doc = await db.collection(collection).doc(id).get();
      const storedData = doc.data();
      if (doc.exists && storedData !== undefined) stored = transformFirestoreData(storedData);
      else if (!admin) throw new DoNotDevError('Entity not found', 'not-found');
    }
    assertCanWrite(descriptor, { op: 'delete', caller, stored });

    await db.collection(collection).doc(id).delete();
    if (stored) await removeDeletedRowFiles(target, [{ ...stored, id }], caller);

    return { success: true };
  };
}

/**
 * Generic function to delete entities from any Firestore collection
 * @param collection - The Firestore collection name
 * @param requiredRole - Minimum role required for this operation
 * @param customSchema - Optional custom request schema
 * @param entity - Entity whose access and editable rules are checked; else the one registered for the collection (none: throws at creation)
 * @returns Firebase callable function
 * @throws {DoNotDevError} `internal` at creation when no entity is passed nor registered
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
export const deleteEntity = (
  collection: string,
  requiredRole: UserRole,
  customSchema?: v.BaseSchema<unknown, DeleteEntityRequest, v.BaseIssue<unknown>>,
  entity?: Entity
): CallableFunction<DeleteEntityRequest, Promise<{ success: boolean }>> => {
  const requestSchema =
    customSchema ||
    v.object({
      id: v.pipe(v.string(), v.minLength(1)),
    });

  return createBaseFunction(
    CRUD_CONFIG,
    requestSchema,
    'delete_entity',
    deleteEntityLogicFactory(collection, entity),
    requiredRole
  );
};
