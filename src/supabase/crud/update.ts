// packages/functions/src/supabase/crud/update.ts

/**
 * @fileoverview Generic handler to update an entity in Supabase.
 * @description Provides a reusable implementation for updating documents in PostgreSQL with validation.
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import * as v from 'valibot';

import { assertCanWrite, IDEMPOTENCY_KEY_HEADER, prepareUpdate, REMOVED_STATUS } from '@donotdev/core/server';
import type { Entity, UserRole, UniqueKeyDefinition } from '@donotdev/core/server';
import { defaultFieldMapper } from '@donotdev/supabase/server';

import { callerUid, writeDescriptorOf } from '../../shared/crud/access.js';
import { updateMetadata } from '../../shared/metadata.js';
import { writtenOf } from '../../shared/crud/written.js';
import { DoNotDevError } from '../../shared/utils.js';
import {
  idempotent,
  readIdempotencyKey,
} from '../../shared/idempotency/index.js';
import { postgresIdempotencyKeys } from '../../shared/idempotency/postgres.js';
import { createSupabaseHandler } from '../baseFunction.js';

const mapper = defaultFieldMapper;

/** Request payload for updating an entity by ID with optional idempotency. */
export type UpdateEntityRequest = {
  id: string;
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
 * Check unique key constraints for modified fields only
 */
async function checkUniqueKeys(
  collection: string,
  id: string,
  payload: Record<string, unknown>,
  uniqueKeys: UniqueKeyDefinition[],
  isDraft: boolean,
  supabaseAdmin: SupabaseClient
): Promise<void> {
  for (const uniqueKey of uniqueKeys) {
    if (isDraft && uniqueKey.skipForDrafts === true) continue;

    // Only check fields that are being modified
    const modifiedFields = uniqueKey.fields.filter((field) => field in payload);
    if (modifiedFields.length === 0) continue;

    // Check if all fields in the unique key have values
    const allFieldsHaveValues = uniqueKey.fields.every(
      (field) => payload[field] != null && payload[field] !== ''
    );
    if (!allFieldsHaveValues) continue;

    // Build query excluding current document
    let query = supabaseAdmin.from(collection).select('*');
    for (const field of uniqueKey.fields) {
      query = query.eq(
        mapper.toBackendField(field),
        normalizeValue(payload[field])
      );
    }
    query = query.neq('id', id);
    // A soft-deleted row is gone: it never holds a key (same rule as the generated unique index)
    query = query.neq('status', REMOVED_STATUS);

    const { data: existing, error } = await query.limit(1);

    if (!error && existing && existing.length > 0) {
      const fieldNames = uniqueKey.fields.join(' + ');
      throw new DoNotDevError(
        uniqueKey.errorMessage || `Duplicate ${fieldNames}`,
        'already-exists',
        {
          details: {
            fields: uniqueKey.fields,
            existingId: existing[0].id,
          },
        }
      );
    }
  }
}

/**
 * Create a Supabase Edge Function handler for updating an entity.
 *
 * CRUD update rules (`prepareUpdate`, core/schemas crud/update), as on the client: the
 * stored row gives the patch its status and a published draft its whole record. The
 * rules' `written` (parsed sent keys) is stored, never the raw payload.
 *
 * Write check (`assertCanWrite`, core/schemas crud/access; the service role bypasses the
 * database rules, so this is the only enforcement): the caller's role reaches
 * `access.update`; below admin the caller owns the stored row (`access.owners`); every sent
 * field that changes follows its `editable` rule on update. Refused with
 * `permission-denied`, `details { collection, op, reason, field?, rule? }`.
 *
 * @param collection - The Supabase table name
 * @param documentSchema - The update schema (`createSchemas(entity).update`): validates what a non-draft update writes (the whole merged row when it enters a visible status)
 * @param draftDocumentSchema - The draft schema (`createSchemas(entity).draft`): validates the resulting row of a draft
 * @param requiredRole - Minimum role required for this operation
 * @param entity - Entity whose access and editable rules are checked; else the one registered for the collection (none: throws at creation)
 * @returns A `(req: Request) => Promise<Response>` handler for Deno.serve
 * @throws {DoNotDevError} `internal` at creation when no entity is passed nor registered
 */
export function createSupabaseUpdateEntity(
  collection: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- why: accepts schemas of any output type; v.GenericSchema would make InferOutput unknown for callers (breaking)
  documentSchema: v.BaseSchema<unknown, any, v.BaseIssue<unknown>>,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- why: accepts schemas of any output type; v.GenericSchema would make InferOutput unknown for callers (breaking)
  draftDocumentSchema: v.BaseSchema<unknown, any, v.BaseIssue<unknown>>,
  requiredRole: UserRole,
  entity?: Entity
) {
  const descriptor = writeDescriptorOf(collection, entity);
  const requestSchema = v.object({
    id: v.pipe(v.string(), v.minLength(1)),
    payload: v.record(v.string(), v.unknown()),
    idempotencyKey: v.optional(v.string()),
  });

  return createSupabaseHandler(
    `update_${collection}`,
    requestSchema,
    async (data: UpdateEntityRequest, ctx) => {
      const { id, payload } = data;
      const { uid, userRole, supabaseAdmin } = ctx;

      // One update per key (header, else body `idempotencyKey`): a retry replays the result
      const key = readIdempotencyKey(ctx.headers.get(IDEMPOTENCY_KEY_HEADER), data);
      const scope = { caller: uid, operation: `update_${collection}`, key, input: { id, payload } };
      return idempotent(postgresIdempotencyKeys(supabaseAdmin), scope, async () => {
        // Fetch existing document
        const { data: existing, error: fetchError } = await supabaseAdmin
          .from(collection)
          .select('*')
          .eq('id', id)
          .single();

        if (fetchError || !existing) {
          throw new DoNotDevError('Entity not found', 'not-found');
        }

        // G75: `existing` comes from DB in snake_case, converted to camelCase via fromBackendRow.
        // `payload` arrives from the client in camelCase. The merge produces a camelCase object
        // which is later converted back to snake_case via toBackendKeys before the UPDATE query.
        const merged = {
          ...(mapper.fromBackendRow(existing) as Record<string, unknown>),
          ...payload,
        };
        // CRUD update rules (core/schemas crud/update) on the stored row.
        const stored = mapper.fromBackendRow(existing) as Record<string, unknown>;
        assertCanWrite(descriptor, {
          op: 'update',
          role: userRole,
          uid: callerUid(ctx),
          values: payload,
          stored,
        });
        const prepared = prepareUpdate(
          { draft: draftDocumentSchema, update: documentSchema },
          { id, patch: payload, stored }
        );
        const isDraft = prepared.schemaKey === 'draft';

        // Check unique keys if schema has metadata with uniqueKeys
        const schemaWithMeta = documentSchema as {
          metadata?: { uniqueKeys?: UniqueKeyDefinition[] };
        };
        const uniqueKeys = schemaWithMeta.metadata?.uniqueKeys;

        if (uniqueKeys && uniqueKeys.length > 0) {
          await checkUniqueKeys(
            collection,
            id,
            merged,
            uniqueKeys,
            isDraft,
            supabaseAdmin
          );
        }

        const written = writtenOf(prepared, collection, 'update');

        const metadata = updateMetadata(uid);
        const snakeMetadata = mapper.toBackendKeys(
          metadata as Record<string, unknown>
        );
        const snakePayload = mapper.toBackendKeys(written);

        // Update document (DB sets updated_at via trigger)
        const { data: updated, error } = await supabaseAdmin
          .from(collection)
          .update({
            ...snakePayload,
            ...snakeMetadata,
          })
          .eq('id', id)
          .select()
          .single();

        if (error) {
          throw new DoNotDevError(
            `Failed to update entity: ${error.message}`,
            'internal'
          );
        }

        const result = mapper.fromBackendRow(updated) as Record<string, unknown>;

        return result;
      });
    },
    requiredRole
  );
}
