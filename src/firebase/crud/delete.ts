// packages/functions/src/firebase/crud/delete.ts

/**
 * @fileoverview Generic function to delete an entity.
 * @description Provides a reusable implementation for deleting documents in Firestore with reference checking.
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */

import { logger } from 'firebase-functions/v2';
import type {
  CallableFunction,
  CallableRequest,
} from 'firebase-functions/v2/https';
import * as v from 'valibot';

import { assertCanWrite, isAdminCaller } from '@donotdev/core/server';
import type { Caller, Entity, UserRole } from '@donotdev/core/server';
import { getFirebaseAdminFirestore } from '@donotdev/firebase/server';

import { entityOf, writeDescriptorOf } from '../../shared/crud/access.js';
import { transformFirestoreData } from '../../shared/index.js';
import { DoNotDevError } from '../../shared/utils.js';
import { createBaseFunction } from '../baseFunction.js';
import { CRUD_CONFIG } from '../config/constants.js';
import { removeDeletedRowFiles, storesFiles } from './rowFiles.js';

export type DeleteEntityRequest = { id: string };

/**
 * Finds Firestore documents that reference a document.
 *
 * Firebase-only: lives here, not in `shared/utils.ts`, which Supabase Edge
 * Functions import (the edge bundler resolves every import of that module).
 *
 * @param collection - Collection of the document to delete
 * @param docId - Id of the document to delete
 * @param referenceMetadata - Incoming references to check (none: no check)
 * @returns One entry per referencing collection field
 *
 * @version 0.2.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
async function findReferences(
  collection: string,
  docId: string,
  referenceMetadata?: {
    incoming?: Array<{
      sourceCollection: string;
      sourceField: string;
    }>;
  }
): Promise<Array<{ collection: string; field: string; count: number }>> {
  const references: Array<{
    collection: string;
    field: string;
    count: number;
  }> = [];

  if (!referenceMetadata?.incoming?.length) {
    return references;
  }

  const db = getFirebaseAdminFirestore();

  for (const ref of referenceMetadata.incoming) {
    const snapshot = await db
      .collection(ref.sourceCollection)
      .where(ref.sourceField, '==', docId)
      .limit(1)
      .get();

    if (!snapshot.empty) {
      references.push({
        collection: ref.sourceCollection,
        field: ref.sourceField,
        count: snapshot.size,
      });
    }
  }

  return references;
}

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

    // Below admin the row's owner decides: read the stored document first. Admins skip the
    // read, unless the entity stores files (removed with the row: rowFiles.ts).
    let stored: Record<string, unknown> | undefined;
    const admin = isAdminCaller(caller);
    if (!admin || storesFiles(target)) {
      const doc = await db.collection(collection).doc(id).get();
      const storedData = doc.data();
      if (doc.exists && storedData !== undefined) stored = transformFirestoreData(storedData);
      else if (!admin) throw new DoNotDevError('Entity not found', 'not-found');
    }
    assertCanWrite(descriptor, { op: 'delete', caller, stored });

    // Check for references to this document
    const references = await findReferences(collection, id);

    // Prevent deletion if references exist
    if (references.length > 0) {
      throw new DoNotDevError(
        'Cannot delete: item is referenced by other entities',
        'permission-denied',
        { details: { references } }
      );
    }

    // Delete the document, then its files (not keyed by the row; a failure is logged)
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
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- why: accepts schemas of any output type; v.GenericSchema would make InferOutput unknown for callers (breaking)
  customSchema?: v.BaseSchema<unknown, any, v.BaseIssue<unknown>>,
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
