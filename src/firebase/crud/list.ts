/**
 * @fileoverview Generic function to list entities with pagination, filtering, and sorting.
 * @description Provides a reusable implementation for listing documents from Firestore with advanced query capabilities.
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */

import type { WhereFilterOp } from 'firebase-admin/firestore';
import { logger } from 'firebase-functions/v2';
import type {
  CallableFunction,
  CallableRequest,
} from 'firebase-functions/v2/https';
import * as v from 'valibot';

import {
  BASE_FIELD_VISIBILITY,
  filterVisibleFields,
  isAdminCaller,
  readAccessRefusal,
  readFilterOf,
} from '@donotdev/core/server';
import type {
  Caller,
  Entity,
  EntityDescriptor,
  EntityOwnershipConfig,
  EntityOwnershipPublicCondition,
  UserRole,
} from '@donotdev/core/server';
import type { Query } from '@donotdev/firebase/server';
import { getFirebaseAdminFirestore } from '@donotdev/firebase/server';

import { firestoreWhereOp } from './whereOperator.js';
import {
  assertFieldsReadable,
  assertReadAudience,
  entityOf,
  writeDescriptorOf,
} from '../../shared/crud/access.js';
import { listPicture } from '../../shared/crud/listPicture.js';
import { transformFirestoreData } from '../../shared/index.js';
import { DoNotDevError } from '../../shared/utils.js';
import { createBaseFunction } from '../baseFunction.js';
import { CRUD_READ_CONFIG } from '../config/constants.js';

export interface ListEntityRequest {
  where?: Array<[string, unknown, unknown]>;
  orderBy?: Array<[string, 'asc' | 'desc']>;
  limit?: number;
  startAfterId?: string;
  search?: {
    field: string;
    query: string;
  };
}

/**
 * Apply public-condition where clauses to a query (for listCard when ownership is set).
 */
function applyPublicCondition(
  query: Query,
  publicCondition: EntityOwnershipPublicCondition[]
): Query {
  let q = query;
  for (const c of publicCondition) {
    // why: core types publicCondition.op as string; Firestore validates the operator at runtime
    q = q.where(c.field, c.op as WhereFilterOp, c.value);
  }
  return q;
}

const BASE_VISIBILITY: Readonly<Record<string, string>> = BASE_FIELD_VISIBILITY;

/** A base field `defineEntity` added at its default visibility: every list may filter and sort on it. */
function isBaseField(descriptor: EntityDescriptor, field: string): boolean {
  return field in BASE_VISIBILITY && descriptor.fields[field]?.visibleAt === BASE_VISIBILITY[field];
}

/**
 * Generic business logic for listing entities
 * Base function handles: validation, auth, rate limiting, monitoring
 *
 * A caller the read audience refuses outright is refused (`assertReadAudience`). Below admin
 * the query carries `readFilterOf` (hidden statuses) as Firestore `where` clauses, so paging
 * (`startAfter`, `hasMore`) stays exact; each returned row must still pass the read rule
 * (`readAccessRefusal`: owner and tier rules of the audience), else it is dropped. `status
 * not-in` with another field's `where` or `orderBy` needs a composite index.
 *
 * A `where`, `orderBy` or `search` of the request on a field the caller does not see is refused
 * (`assertFieldsReadable`): the rows it keeps, or their order, would disclose its values. The
 * base fields (`createdAt`, `status`...) stay allowed; so do owner fields in the caller's own list.
 *
 * @param collection - The Firestore collection name
 * @param documentSchema - The Valibot schema for field visibility
 * @param listFields - Optional field names to include (plus id)
 * @param ownership - Optional ownership config for list constraints
 * @param isListCard - When true and ownership is set, applies public condition; when false, "mine" filter
 * @param entity - Entity whose read rule filters the list; else the one registered for the collection (none: throws at creation)
 * @returns The callable logic (exported for unit tests)
 * @throws {DoNotDevError} `internal` at creation when no entity is passed nor registered
 *
 * @version 0.2.0
 * @since 0.0.1
 */
export function listEntitiesLogicFactory(
  collection: string,
  documentSchema: v.GenericSchema,
  listFields?: string[],
  ownership?: EntityOwnershipConfig,
  isListCard?: boolean,
  entity?: Entity
) {
  const descriptor = writeDescriptorOf(collection, entity);
  const entityFields: Readonly<Record<string, { type: string } | undefined>> = entityOf(collection, entity).fields;
  return async function listEntitiesLogic(
    data: ListEntityRequest,
    context: {
      uid: string;
      userRole: UserRole;
      caller: Caller;
      request: CallableRequest<ListEntityRequest>;
    }
  ) {
    const { where = [], orderBy = [], limit, startAfterId, search } = data;
    const { uid, caller } = context;
    const at = new Date();
    assertReadAudience(descriptor, caller);

    const isAdmin = isAdminCaller(caller);

    const db = getFirebaseAdminFirestore();
    let query: Query = db.collection(collection);

    for (const clause of readFilterOf(descriptor, caller, at)) {
      query = query.where(clause.field, firestoreWhereOp(clause.field, clause.operator), clause.value);
    }

    if (ownership && !isAdmin) {
      if (
        isListCard &&
        ownership.publicCondition &&
        ownership.publicCondition.length > 0
      ) {
        query = applyPublicCondition(query, ownership.publicCondition);
      } else if (!isListCard && ownership.ownerFields.length > 0) {
        if (ownership.ownerFields.length > 1) {
          throw new DoNotDevError(
            `Multiple ownerFields (${ownership.ownerFields.join(', ')}) are not supported for Firestore list queries. Use a single ownerIds array field with array-contains instead.`,
            'invalid-argument'
          );
        }
        const firstOwnerField = ownership.ownerFields[0];
        query = query.where(firstOwnerField, '==', uid);
      }
    }

    const ownList = ownership !== undefined && !isAdmin && !isListCard && ownership.ownerFields.length > 0;
    const named = [
      ...where.map(([field]) => field),
      ...orderBy.map(([field]) => field),
      ...(search ? [search.field] : []),
    ].map((field) => field.split('.', 1)[0] ?? field);
    assertFieldsReadable(
      descriptor,
      named.filter((field) => !isBaseField(descriptor, field)),
      caller,
      ownList ? { [ownership.ownerFields[0] ?? '']: uid } : undefined
    );

    if (search) {
      const { field, query: searchQuery } = search;
      if (listFields && listFields.length > 0) {
        if (!listFields.includes(field)) {
          throw new DoNotDevError(
            `Search field '${field}' is not allowed`,
            'invalid-argument'
          );
        }
      } else if (field.startsWith('_') || field.includes('.')) {
        throw new DoNotDevError(
          `Search field '${field}' is not allowed`,
          'invalid-argument'
        );
      }
      query = query
        .where(field, '>=', searchQuery)
        .where(field, '<=', searchQuery + '\uf8ff');
    }

    for (const [field, operator, value] of where) {
      if (listFields && listFields.length > 0) {
        if (
          !listFields.includes(field) &&
          field !== 'status' &&
          field !== 'id'
        ) {
          throw new DoNotDevError(
            `Where field '${field}' is not allowed`,
            'invalid-argument'
          );
        }
      } else if (field.startsWith('_') || field.includes('.')) {
        throw new DoNotDevError(
          `Where field '${field}' is not allowed`,
          'invalid-argument'
        );
      }
      query = query.where(field, firestoreWhereOp(field, operator), value);
    }

    for (const [field, direction] of orderBy) {
      query = query.orderBy(field, direction);
    }

    if (startAfterId) {
      const startAfterDoc = await db
        .collection(collection)
        .doc(startAfterId)
        .get();

      if (!startAfterDoc.exists) {
        throw new DoNotDevError('Start after document not found', 'not-found');
      }

      query = query.startAfter(startAfterDoc);
    }

    const MAX_LIST_LIMIT = 1000;
    const effectiveLimit =
      limit !== undefined && limit > 0
        ? Math.min(limit, MAX_LIST_LIMIT)
        : MAX_LIST_LIMIT;
    if (limit !== undefined && limit > MAX_LIST_LIMIT) {
      logger.warn(
        `[list_entities] Requested limit ${limit} exceeds MAX_LIST_LIMIT (${MAX_LIST_LIMIT}), capping`,
        {
          requestedLimit: limit,
          effectiveLimit,
          collection,
        }
      );
    }
    query = query.limit(effectiveLimit);

    const snapshot = await query.get();

    const readable = snapshot.docs.filter(
      (doc) => readAccessRefusal(descriptor, { caller, row: transformFirestoreData(doc.data() || {}), at }) === null
    );
    const docs = readable.map((doc) => {
      const rawData = doc.data() || {};
      const visibleData = filterVisibleFields(rawData, documentSchema, caller);

      if (listFields && listFields.length > 0) {
        const filtered: Record<string, unknown> = { id: doc.id };
        for (const field of listFields) {
          if (field in visibleData) {
            const value = visibleData[field];
            filtered[field] = listPicture(value, entityFields[field]?.type);
          }
        }
        return filtered;
      }

      const optimizedData: Record<string, unknown> = { id: doc.id };
      for (const [key, value] of Object.entries(visibleData)) {
        optimizedData[key] = listPicture(value, entityFields[key]?.type);
      }
      return optimizedData;
    });

    return {
      items: transformFirestoreData(docs),
      lastVisible: snapshot.docs[snapshot.docs.length - 1]?.id || null,
      count: docs.length,
      hasMore: snapshot.docs.length === effectiveLimit,
    };
  };
}

/**
 * Generic function to list entities from any Firestore collection
 * @param collection - The Firestore collection name
 * @param documentSchema - The Valibot schema for document validation
 * @param requiredRole - Minimum role required for this operation
 * @param customSchema - Optional custom request schema
 * @param listFields - Optional array of field names to include (plus id). If not provided, all visible fields are returned.
 * @param ownership - Optional ownership config for list constraints
 * @param isListCard - When true and ownership is set, applies public condition; when false, applies "mine" filter
 * @param entity - Entity whose read rule (hidden statuses) filters the list below admin; else the one registered for the collection (none: throws at creation)
 * @returns Firebase callable function
 * @throws {DoNotDevError} `internal` at creation when no entity is passed nor registered
 */
export const listEntities = (
  collection: string,
  documentSchema: v.BaseSchema<unknown, unknown, v.BaseIssue<unknown>>,
  requiredRole: UserRole,
  customSchema?: v.BaseSchema<unknown, ListEntityRequest, v.BaseIssue<unknown>>,
  listFields?: string[],
  ownership?: EntityOwnershipConfig,
  isListCard?: boolean,
  entity?: Entity
): CallableFunction<ListEntityRequest, Promise<unknown>> => {
  const requestSchema =
    customSchema ||
    v.object({
      where: v.optional(
        v.array(v.tuple([v.string(), v.unknown(), v.unknown()]))
      ),
      orderBy: v.optional(
        v.array(v.tuple([v.string(), v.picklist(['asc', 'desc'])]))
      ),
      limit: v.optional(v.pipe(v.number(), v.minValue(1), v.maxValue(1000))),
      startAfterId: v.optional(v.string()),
      search: v.optional(
        v.object({
          field: v.string(),
          query: v.string(),
        })
      ),
    });

  return createBaseFunction(
    CRUD_READ_CONFIG,
    requestSchema,
    'list_entities',
    listEntitiesLogicFactory(
      collection,
      documentSchema,
      listFields,
      ownership,
      isListCard,
      entity
    ),
    requiredRole
  );
};
