// packages/functions/src/supabase/crud/create.ts

/**
 * @fileoverview Generic handler to create an entity in Supabase.
 * @description Provides a reusable implementation for creating documents in PostgreSQL with validation.
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import * as v from 'valibot';

import {
  assertCanWrite,
  filterVisibleFields,
  IDEMPOTENCY_KEY_HEADER,
  prepareCreate,
  REMOVED_STATUS,
} from '@donotdev/core/server';
import type { Entity, UserRole, UniqueKeyDefinition } from '@donotdev/core/server';
import { defaultFieldMapper } from '@donotdev/supabase/server';

import { callerUid, writeDescriptorOf } from '../../shared/crud/access.js';
import { createMetadata } from '../../shared/metadata.js';
import { writtenOf } from '../../shared/crud/written.js';
import { DoNotDevError } from '../../shared/utils.js';
import {
  idempotent,
  readIdempotencyKey,
} from '../../shared/idempotency/index.js';
import { postgresIdempotencyKeys } from '../../shared/idempotency/postgres.js';
import { createSupabaseHandler } from '../baseFunction.js';

const mapper = defaultFieldMapper;

/** Request payload for creating an entity with optional idempotency. */
export type CreateEntityRequest = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- why: exported signature; narrowing it is a breaking change for importers (deferred to a major, any-audit 2026-11-11)
  payload: Record<string, any>;
  idempotencyKey?: string;
};

/**
 * Normalize a value for case-insensitive comparison
 */
function normalizeValue(value: unknown): unknown {
  if (typeof value === 'string') {
    return value.toLowerCase();
  }
  return value;
}

/**
 * Normalize unique key fields in payload to lowercase (for strings)
 */
function normalizePayloadForUniqueKeys(
  payload: Record<string, unknown>,
  uniqueKeys: UniqueKeyDefinition[]
): Record<string, unknown> {
  const normalized = { ...payload };
  for (const uniqueKey of uniqueKeys) {
    for (const field of uniqueKey.fields) {
      if (typeof normalized[field] === 'string') {
        normalized[field] = normalized[field].toLowerCase();
      }
    }
  }
  return normalized;
}

/**
 * Check unique key constraints against existing documents
 */
async function checkUniqueKeys(
  collection: string,
  payload: Record<string, unknown>,
  uniqueKeys: UniqueKeyDefinition[],
  isDraft: boolean,
  supabaseAdmin: SupabaseClient
): Promise<
  | { found: false }
  | { found: true; existingDoc: Record<string, unknown>; findOrCreate: boolean }
> {
  for (const uniqueKey of uniqueKeys) {
    // Skip validation for drafts only if explicitly opted in
    if (isDraft && uniqueKey.skipForDrafts === true) continue;

    // Check if all fields in the unique key have values
    const allFieldsHaveValues = uniqueKey.fields.every(
      (field) => payload[field] != null && payload[field] !== ''
    );
    if (!allFieldsHaveValues) continue;

    let query = supabaseAdmin.from(collection).select('*');
    for (const field of uniqueKey.fields) {
      query = query.eq(
        mapper.toBackendField(field),
        normalizeValue(payload[field])
      );
    }
    // A soft-deleted row is gone: it never holds a key (same rule as the generated unique index)
    query = query.neq('status', REMOVED_STATUS);

    const { data: existing, error } = await query.limit(1);

    if (!error && existing && existing.length > 0) {
      const existingDoc = mapper.fromBackendRow(existing[0]) as Record<
        string,
        unknown
      >;

      if (uniqueKey.findOrCreate) {
        return { found: true, existingDoc, findOrCreate: true };
      }

      // Throw duplicate error
      const fieldNames = uniqueKey.fields.join(' + ');
      throw new DoNotDevError(
        uniqueKey.errorMessage || `Duplicate ${fieldNames}`,
        'already-exists',
        {
          details: {
            fields: uniqueKey.fields,
            existingId: existingDoc.id,
          },
        }
      );
    }
  }

  return { found: false };
}

/**
 * Create a Supabase Edge Function handler for creating an entity.
 *
 * Status rule: a create without status gets `DEFAULT_STATUS_VALUE`; the CRUD rules
 * picks the draft or create schema; the parse output is inserted, never the raw payload.
 *
 * Write check (`assertCanWrite`, core/schemas crud/access; the service role bypasses the
 * database rules, so this is the only enforcement): the caller's role reaches
 * `access.create`, and every sent field follows its `editable` rule on create (an unset
 * value passes). Refused with `permission-denied`,
 * `details { collection, op, reason, field?, rule? }`.
 *
 * @param collection - The Supabase table name
 * @param createDocumentSchema - The create schema (`createSchemas(entity).create`)
 * @param draftDocumentSchema - The draft schema (`createSchemas(entity).draft`)
 * @param requiredRole - Minimum role required for this operation
 * @param entity - Entity whose access and editable rules are checked; else the one registered for the collection (none: throws at creation)
 * @returns A `(req: Request) => Promise<Response>` handler for Deno.serve
 * @throws {DoNotDevError} `internal` at creation when no entity is passed nor registered
 */
export function createSupabaseCreateEntity(
  collection: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- why: accepts schemas of any output type; v.GenericSchema would make InferOutput unknown for callers (breaking)
  createDocumentSchema: v.BaseSchema<unknown, any, v.BaseIssue<unknown>>,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- why: accepts schemas of any output type; v.GenericSchema would make InferOutput unknown for callers (breaking)
  draftDocumentSchema: v.BaseSchema<unknown, any, v.BaseIssue<unknown>>,
  requiredRole: UserRole,
  entity?: Entity
) {
  const descriptor = writeDescriptorOf(collection, entity);
  const requestSchema = v.object({
    payload: v.record(v.string(), v.unknown()),
    idempotencyKey: v.optional(v.string()),
  });

  return createSupabaseHandler(
    `create_${collection}`,
    requestSchema,
    async (data: CreateEntityRequest, ctx) => {
      const { payload } = data;
      const { uid, userRole, supabaseAdmin } = ctx;

      assertCanWrite(descriptor, {
        op: 'create',
        role: userRole,
        uid: callerUid(ctx),
        values: payload,
      });

      // One create per key (header, else body `idempotencyKey`): a retry replays the result
      const key = readIdempotencyKey(ctx.headers.get(IDEMPOTENCY_KEY_HEADER), data);
      const scope = { caller: uid, operation: `create_${collection}`, key, input: payload };
      return idempotent(postgresIdempotencyKeys(supabaseAdmin), scope, async () => {
        // CRUD create rules (core/schemas crud/create), as on the client.
        const schemas = { create: createDocumentSchema, draft: draftDocumentSchema };
        const isDraft = prepareCreate(schemas, payload).schemaKey === 'draft';

        // Check unique keys if schema has metadata with uniqueKeys
        const schemaWithMeta = createDocumentSchema as {
          metadata?: { uniqueKeys?: UniqueKeyDefinition[] };
        };
        const uniqueKeys = schemaWithMeta.metadata?.uniqueKeys;

        if (uniqueKeys && uniqueKeys.length > 0) {
          const checkResult = await checkUniqueKeys(
            collection,
            payload,
            uniqueKeys,
            isDraft,
            supabaseAdmin
          );

          if (checkResult.found && checkResult.findOrCreate) {
            // G67: Apply same visibility filtering as normal create path
            return filterVisibleFields(
              checkResult.existingDoc,
              createDocumentSchema,
              userRole
            );
          }
        }

        // Normalize unique key fields to lowercase for case-insensitive storage
        const normalizedPayload =
          uniqueKeys && uniqueKeys.length > 0
            ? normalizePayloadForUniqueKeys(payload, uniqueKeys)
            : payload;

        // Insert the rules' `written` (resulting status included), never the raw payload.
        const written = writtenOf(prepareCreate(schemas, normalizedPayload), collection, 'create');

        const metadata = createMetadata(uid);
        const snakeMetadata = mapper.toBackendKeys(
          metadata as Record<string, unknown>
        );
        const snakePayload = mapper.toBackendKeys(written);

        // Insert document (DB sets created_at/updated_at via triggers)
        const { data: inserted, error } = await supabaseAdmin
          .from(collection)
          .insert({
            ...snakePayload,
            ...snakeMetadata,
          })
          .select()
          .single();

        if (error) {
          throw new DoNotDevError(
            `Failed to create entity: ${error.message}`,
            'internal'
          );
        }

        const result = mapper.fromBackendRow(
          inserted as Record<string, unknown>
        ) as Record<string, unknown>;

        return result;
      });
    },
    requiredRole
  );
}
