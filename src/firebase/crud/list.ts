// packages/functions/src/firebase/crud/list.ts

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
  filterVisibleFields,
  isAdminCaller,
  readAccessRefusal,
  readFilterOf,
} from '@donotdev/core/server';
import type {
  Caller,
  Entity,
  EntityOwnershipConfig,
  EntityOwnershipPublicCondition,
  UserRole,
} from '@donotdev/core/server';
import type { Query } from '@donotdev/firebase/server';
import { getFirebaseAdminFirestore } from '@donotdev/firebase/server';

import { assertReadAudience, writeDescriptorOf } from '../../shared/crud/access.js';
import { transformFirestoreData } from '../../shared/index.js';
import { DoNotDevError } from '../../shared/utils.js';
import { createBaseFunction } from '../baseFunction.js';
import { CRUD_READ_CONFIG } from '../config/constants.js';
import { firestoreWhereOp } from './whereOperator.js';

export interface ListEntityRequest {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- why: exported request type; consumers reading where values would get unknown (breaking)
  where?: Array<[string, any, any]>;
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

    // Start with a Query (not a CollectionReference)
    const db = getFirebaseAdminFirestore();
    let query: Query = db.collection(collection);

    // The read rule (core/schemas crud/read): below admin, no hidden status. The admin SDK
    // skips the database rules: the only check. A query clause, so paging stays exact.
    for (const clause of readFilterOf(descriptor, caller, at)) {
      query = query.where(clause.field, firestoreWhereOp(clause.field, clause.operator), clause.value);
    }

    // Ownership: when set and not admin, listCard = public condition, list = mine filter
    if (ownership && !isAdmin) {
      if (
        isListCard &&
        ownership.publicCondition &&
        ownership.publicCondition.length > 0
      ) {
        query = applyPublicCondition(query, ownership.publicCondition);
      } else if (!isListCard && ownership.ownerFields.length > 0) {
        // G53: Multiple ownerFields are not supported in a single Firestore query.
        // Throw an explicit error instead of silently degrading to first field only.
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

    // Apply search if provided
    if (search) {
      const { field, query: searchQuery } = search;
      // Validate search.field against entity schema (listFields as allowlist)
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

    // Apply where clauses for filtering — validate field names against entity schema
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

    // Apply ordering
    for (const [field, direction] of orderBy) {
      query = query.orderBy(field, direction);
    }

    // Apply pagination with startAfterId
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

    // W13: Cap at MAX_LIST_LIMIT to prevent unbounded reads (DoS via cost amplification).
    const MAX_LIST_LIMIT = 1000;
    const effectiveLimit =
      limit !== undefined && limit > 0
        ? Math.min(limit, MAX_LIST_LIMIT)
        : MAX_LIST_LIMIT;
    // G56: Warn when the requested limit exceeds MAX_LIST_LIMIT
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

    // Execute the query
    const snapshot = await query.get();

    // Helper: Check if value is a Picture object (has thumbUrl and fullUrl)
    const isPictureObject = (
      value: unknown
    ): value is { thumbUrl: unknown; fullUrl: unknown } => {
      return (
        typeof value === 'object' &&
        value !== null &&
        'thumbUrl' in value &&
        'fullUrl' in value
      );
    };

    // Helper: Optimize picture fields for listCard (only return first picture's thumbUrl)
    const optimizePictureField = (value: unknown): unknown => {
      if (Array.isArray(value) && value.length > 0) {
        // Array of pictures - return just the first picture's thumbUrl
        const firstPicture = value[0];
        if (isPictureObject(firstPicture)) {
          return firstPicture.thumbUrl || firstPicture.fullUrl || null;
        }
        // If first item is a string, return it as-is
        if (typeof firstPicture === 'string') {
          return firstPicture;
        }
      } else if (isPictureObject(value)) {
        // Single picture object - return thumbUrl
        return value.thumbUrl || value.fullUrl || null;
      }
      // Not a picture, return as-is
      return value;
    };

    // The rows the read rule gives the caller, each with the fields it sees on that row
    const readable = snapshot.docs.filter(
      (doc) => readAccessRefusal(descriptor, { caller, row: transformFirestoreData(doc.data() || {}), at }) === null
    );
    const docs = readable.map((doc) => {
      const rawData = doc.data() || {};
      const visibleData = filterVisibleFields(rawData, documentSchema, caller);

      // If listFields specified, filter to only those fields (plus id always)
      if (listFields && listFields.length > 0) {
        const filtered: Record<string, unknown> = { id: doc.id };
        for (const field of listFields) {
          if (field in visibleData) {
            const value = visibleData[field];
            // Optimize picture fields for list views (only need first thumbUrl)
            filtered[field] = optimizePictureField(value);
          }
        }
        return filtered;
      }

      // No listFields restriction, return all visible fields
      // Still optimize picture fields for all list queries (datatables only need thumbUrl)
      const optimizedData: Record<string, unknown> = { id: doc.id };
      for (const [key, value] of Object.entries(visibleData)) {
        optimizedData[key] = optimizePictureField(value);
      }
      return optimizedData;
    });

    // Return the paginated result with metadata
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
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- why: accepts schemas of any output type; v.GenericSchema would make InferOutput unknown for callers (breaking)
  documentSchema: v.BaseSchema<unknown, any, v.BaseIssue<unknown>>,
  requiredRole: UserRole,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- why: accepts schemas of any output type; v.GenericSchema would make InferOutput unknown for callers (breaking)
  customSchema?: v.BaseSchema<unknown, any, v.BaseIssue<unknown>>,
  listFields?: string[],
  ownership?: EntityOwnershipConfig,
  isListCard?: boolean,
  entity?: Entity
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- why: exported signature; narrowing it is a breaking change for importers (deferred to a major, any-audit 2026-11-11)
): CallableFunction<ListEntityRequest, Promise<any>> => {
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
