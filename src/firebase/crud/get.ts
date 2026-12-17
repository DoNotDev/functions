// packages/functions/src/firebase/crud/get.ts

/**
 * @fileoverview Generic function to retrieve a single entity.
 * @description Provides a reusable implementation for retrieving documents from Firestore with visibility filtering.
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

import { assertCanRead, filterVisibleFields } from '@donotdev/core/server';
import type { Caller, Entity, UserRole } from '@donotdev/core/server';
import { getFirebaseAdminFirestore } from '@donotdev/firebase/server';

import { writeDescriptorOf } from '../../shared/crud/access.js';
import { transformFirestoreData } from '../../shared/index.js';
import { DoNotDevError } from '../../shared/utils.js';
import { createBaseFunction } from '../baseFunction.js';
import { CRUD_READ_CONFIG } from '../config/constants.js';

export type GetEntityRequest = { id: string };

/**
 * Generic business logic for getting entities
 * Base function handles: validation, auth, rate limiting, monitoring
 *
 * @param collection - The Firestore collection name
 * @param documentSchema - The Valibot schema for field visibility (its metadata names the owner fields of `owner` visibility)
 * @param entity - Entity whose read rule decides (`assertCanRead`); else the one registered for the collection (none: throws at creation)
 * @returns The callable logic (exported for unit tests)
 * @throws {DoNotDevError} `internal` at creation when no entity is passed nor registered
 *
 * @version 0.2.0
 * @since 0.0.1
 */
export function getEntityLogicFactory(
  collection: string,
  documentSchema: v.GenericSchema,
  entity?: Entity
) {
  const descriptor = writeDescriptorOf(collection, entity);
  return async function getEntityLogic(
    data: GetEntityRequest,
    context: {
      uid: string;
      userRole: UserRole;
      caller: Caller;
      request: CallableRequest<GetEntityRequest>;
    }
  ) {
    const { id } = data;
    const { caller } = context;

    // Get the document reference
    const db = getFirebaseAdminFirestore();
    const docRef = db.collection(collection).doc(id);

    // Retrieve the document
    const doc = await docRef.get();

    // Check if the document exists
    if (!doc.exists) {
      throw new DoNotDevError('Entity not found', 'not-found');
    }

    const rawData = doc.data() || {};

    // The read rule (core/schemas crud/read): owners read theirs; below admin, no hidden
    // status (not-found otherwise). The admin SDK skips the database rules: the only check.
    assertCanRead(descriptor, { caller, row: transformFirestoreData(rawData), at: new Date() });

    // The fields whose visibility admits the caller on this row
    const filteredData = filterVisibleFields(rawData, documentSchema, caller);

    // Transform the document data back to the application format
    return transformFirestoreData({
      id: doc.id,
      ...filteredData,
    });
  };
}

/**
 * Generic function to get entities from any Firestore collection
 * @param collection - The Firestore collection name
 * @param documentSchema - The Valibot schema for document validation
 * @param requiredRole - Minimum role required for this operation
 * @param customSchema - Optional custom request schema
 * @param entity - Entity whose read rule (hidden statuses, `access.read`, owners) decides; else the one registered for the collection (none: throws at creation)
 * @returns Firebase callable function
 * @throws {DoNotDevError} `internal` at creation when no entity is passed nor registered
 */
export const getEntity = (
  collection: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- why: accepts schemas of any output type; v.GenericSchema would make InferOutput unknown for callers (breaking)
  documentSchema: v.BaseSchema<unknown, any, v.BaseIssue<unknown>>,
  requiredRole: UserRole,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- why: accepts schemas of any output type; v.GenericSchema would make InferOutput unknown for callers (breaking)
  customSchema?: v.BaseSchema<unknown, any, v.BaseIssue<unknown>>,
  entity?: Entity
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- why: exported signature; narrowing it is a breaking change for importers (deferred to a major, any-audit 2026-11-11)
): CallableFunction<GetEntityRequest, Promise<any>> => {
  const requestSchema =
    customSchema ||
    v.object({
      id: v.pipe(v.string(), v.minLength(1)),
    });

  return createBaseFunction(
    CRUD_READ_CONFIG,
    requestSchema,
    'get_entity',
    getEntityLogicFactory(collection, documentSchema, entity),
    requiredRole
  );
};
