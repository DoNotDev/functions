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

import { assertCanWrite, hasRoleAccess } from '@donotdev/core/server';
import type { Entity, UserRole } from '@donotdev/core/server';
import { getFirebaseAdminFirestore } from '@donotdev/firebase/server';

import { callerUid, writeDescriptorOf } from '../../shared/crud/access.js';
import { transformFirestoreData } from '../../shared/index.js';
import { DoNotDevError } from '../../shared/utils.js';
import { createBaseFunction } from '../baseFunction.js';
import { CRUD_CONFIG } from '../config/constants.js';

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
 * is read first, `not-found` when missing; admins skip that read). Refused with
 * `permission-denied`, `details { collection, op, reason, field?, rule? }`.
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
  const descriptor = writeDescriptorOf(collection, entity);
  return async function deleteEntityLogic(
    data: DeleteEntityRequest,
    context: {
      uid: string;
      userRole: UserRole;
      request: CallableRequest<DeleteEntityRequest>;
    }
  ) {
    const { id } = data;
    const { userRole } = context;
    const db = getFirebaseAdminFirestore();

    // Below admin the row's owner decides: read the stored document first. Admins skip the read.
    let stored: Record<string, unknown> | undefined;
    if (!hasRoleAccess(userRole, 'admin')) {
      const doc = await db.collection(collection).doc(id).get();
      const storedData = doc.data();
      if (!doc.exists || storedData === undefined) {
        throw new DoNotDevError('Entity not found', 'not-found');
      }
      stored = transformFirestoreData(storedData);
    }
    assertCanWrite(descriptor, {
      op: 'delete',
      role: userRole,
      uid: callerUid(context),
      stored,
    });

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

    // Delete the document
    await db.collection(collection).doc(id).delete();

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
