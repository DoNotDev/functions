/**
 * @fileoverview Generic function to create an entity.
 * @description Provides a reusable implementation for creating documents in Firestore with validation.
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

import {
  assertCanWrite,
  IDEMPOTENCY_KEY_HEADER,
  prepareCreate,
  writeSchemasFor,
} from '@donotdev/core/server';
import type { Caller, Entity, UserRole } from '@donotdev/core/server';
import { getFirebaseAdminFirestore } from '@donotdev/firebase/server';

import { findUniqueKeyMatch, uniqueKeysOf } from './uniqueKeys.js';
import { writeDescriptorOf } from '../../shared/crud/access.js';
import { lowercaseUniqueKeys } from '../../shared/crud/uniqueKeys.js';
import { assertStoredRow, writtenOf } from '../../shared/crud/written.js';
import { firestoreIdempotencyKeys } from '../../shared/idempotency/firestore.js';
import {
  idempotent,
  readIdempotencyKey,
} from '../../shared/idempotency/index.js';
import { createMetadata } from '../../shared/index.js';
import {
  prepareForFirestore,
  transformFirestoreData,
} from '../../shared/index.js';
import { createBaseFunction } from '../baseFunction.js';
import { CRUD_CONFIG } from '../config/constants.js';

export type CreateEntityRequest = {
  payload: Record<string, unknown>;
  idempotencyKey?: string;
};

/**
 * Generic business logic for creating entities
 * Base function handles: validation, auth, rate limiting, monitoring
 *
 * Status rule: a create without status gets `DEFAULT_STATUS_VALUE`; the CRUD rules
 * picks the draft or create schema; the parse output is written, never the raw payload.
 * A required field is demanded from the caller only when it supplies it (CRUD rule 9,
 * `writeSchemasFor`): a plain object schema is needed to leave one out. Firestore has no
 * database `required` check, so the row about to be stored must hold every required field
 * outside a status that may hold an incomplete row (`assertStoredRow`, the twin of the Supabase CHECK):
 * `invalid-argument` otherwise.
 *
 * Write check (`assertCanWrite`, core/schemas crud/access; the admin SDK bypasses the
 * database rules, so this is the only enforcement): the caller's role reaches
 * `access.create`, and every sent field follows its `editable` rule on create (an unset
 * value passes). Refused with
 * `permission-denied`, `details { collection, op, reason, field?, rule? }`.
 *
 * @param collection - The Firestore collection name
 * @param createDocumentSchema - The create schema (`createSchemas(entity).create`)
 * @param draftDocumentSchema - The draft schema (`createSchemas(entity).draft`)
 * @param entity - Entity whose access and editable rules are checked; else the one registered for the collection (none: throws at creation)
 * @returns The callable logic (exported for unit tests)
 * @throws {DoNotDevError} `internal` at creation when no entity is passed nor registered
 *
 * @version 0.2.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
export function createEntityLogicFactory(
  collection: string,
  createDocumentSchema: v.GenericSchema,
  draftDocumentSchema: v.GenericSchema,
  entity?: Entity
) {
  const descriptor = writeDescriptorOf(collection, entity);
  return async function createEntityLogic(
    data: CreateEntityRequest,
    context: {
      uid: string;
      userRole: UserRole;
      caller: Caller;
      request: CallableRequest<CreateEntityRequest>;
    }
  ) {
    const { payload } = data;
    const { uid, caller } = context;

    assertCanWrite(descriptor, { op: 'create', caller, values: payload });

    const key = readIdempotencyKey(context.request.rawRequest.get(IDEMPOTENCY_KEY_HEADER), data);
    const scope = { caller: uid, operation: `create_${collection}`, key, input: payload };
    return idempotent(firestoreIdempotencyKeys(), scope, async () => {
      const schemas = writeSchemasFor(
        { create: createDocumentSchema, draft: draftDocumentSchema },
        descriptor,
        { op: 'create', caller, values: payload }
      );
      const isDraft = prepareCreate(schemas, payload).schemaKey === 'draft';

      const uniqueKeys = uniqueKeysOf(createDocumentSchema);
      const existing = await findUniqueKeyMatch(collection, uniqueKeys, payload, { isDraft });
      if (existing) {
        logger.info('[create_entity] findOrCreate: returning existing document', {
          collection,
          existingId: existing.id,
        });
        return transformFirestoreData({ id: existing.id, ...existing.data() });
      }

      const written = writtenOf(prepareCreate(schemas, lowercaseUniqueKeys(payload, uniqueKeys)), collection, 'create');
      assertStoredRow(descriptor, written, collection, 'create');

      const documentData = {
        ...prepareForFirestore(written),
        ...createMetadata(uid),
      };

      const db = getFirebaseAdminFirestore();
      const docRef = await db.collection(collection).add(documentData);

      const doc = await docRef.get();

      const result = transformFirestoreData({
        id: doc.id,
        ...doc.data(),
      });

      return result;
    });
  };
}

/**
 * Generic function to create entities in any Firestore collection
 * @param collection - The Firestore collection name
 * @param documentSchema - The Valibot schema for document validation
 * @param requiredRole - Minimum role required for this operation
 * @param customSchema - Optional custom request schema
 * @param entity - Entity whose access and editable rules are checked; else the one registered for the collection (none: throws at creation)
 * @returns Firebase callable function
 * @throws {DoNotDevError} `internal` at creation when no entity is passed nor registered
 */
export const createEntity = (
  collection: string,
  createDocumentSchema: v.BaseSchema<unknown, unknown, v.BaseIssue<unknown>>,
  draftDocumentSchema: v.BaseSchema<unknown, unknown, v.BaseIssue<unknown>>,
  requiredRole: UserRole,
  customSchema?: v.BaseSchema<unknown, CreateEntityRequest, v.BaseIssue<unknown>>,
  entity?: Entity
): CallableFunction<CreateEntityRequest, Promise<unknown>> => {
  const requestSchema =
    customSchema ||
    v.object({
      payload: v.record(v.string(), v.unknown()),
      idempotencyKey: v.optional(v.string()),
    });

  return createBaseFunction(
    CRUD_CONFIG,
    requestSchema,
    'create_entity',
    createEntityLogicFactory(
      collection,
      createDocumentSchema,
      draftDocumentSchema,
      entity
    ),
    requiredRole
  );
};
