// packages/functions/src/supabase/crud/delete.ts

/**
 * @fileoverview Generic handler to delete an entity from Supabase.
 * @description Provides a reusable implementation for deleting documents from PostgreSQL.
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import * as v from 'valibot';

import { assertCanWrite, hasRoleAccess } from '@donotdev/core/server';
import type { Entity, UserRole } from '@donotdev/core/server';

import { defaultFieldMapper } from '@donotdev/supabase/server';

import { callerUid, writeDescriptorOf } from '../../shared/crud/access.js';
import { DoNotDevError } from '../../shared/utils.js';
import { createSupabaseHandler } from '../baseFunction.js';

const mapper = defaultFieldMapper;

/** Request payload for deleting a single entity by ID. */
export type DeleteEntityRequest = { id: string };

/**
 * Reference metadata for entity deletion checking
 */
export interface ReferenceMetadata {
  /** Fields in THIS entity that reference OTHER entities */
  outgoing?: Array<{
    field: string;
    targetCollection: string;
    required?: boolean;
  }>;
  /** Fields in OTHER entities that reference THIS entity */
  incoming?: Array<{
    sourceCollection: string;
    sourceField: string;
    required?: boolean;
  }>;
}

/**
 * Find references to a document
 *
 * @param supabaseAdmin - Supabase admin client
 * @param collection - Collection name
 * @param docId - Document ID
 * @param referenceMetadata - Reference metadata from entity
 * @returns Array of reference information
 */
async function findReferences(
  supabaseAdmin: SupabaseClient,
  collection: string,
  docId: string,
  referenceMetadata?: ReferenceMetadata
): Promise<Array<{ collection: string; field: string; count: number }>> {
  const references: Array<{
    collection: string;
    field: string;
    count: number;
  }> = [];

  if (!referenceMetadata) {
    return references;
  }

  // Check incoming references (other entities reference this one)
  if (referenceMetadata.incoming) {
    for (const ref of referenceMetadata.incoming) {
      const { count, error } = await supabaseAdmin
        .from(ref.sourceCollection)
        .select('*', { count: 'exact', head: true })
        .eq(ref.sourceField, docId);

      if (!error && count && count > 0) {
        references.push({
          collection: ref.sourceCollection,
          field: ref.sourceField,
          count,
        });
      }
    }
  }

  // Check outgoing references (this entity references others)
  // Note: Outgoing references don't prevent deletion, but we track them for info
  if (referenceMetadata.outgoing) {
    // For now, we only check incoming references as they prevent deletion
    // Outgoing references are informational only
  }

  return references;
}

/**
 * Create a Supabase Edge Function handler for deleting an entity.
 *
 * Write check (`assertCanWrite`, core/schemas crud/access; the service role bypasses the
 * database rules, so this is the only enforcement): the caller's role reaches
 * `access.delete`; below admin the caller owns the stored row (`access.owners`; the row is
 * read first, `not-found` when missing; admins skip that read). Refused with
 * `permission-denied`, `details { collection, op, reason, field?, rule? }`.
 *
 * @param collection - The Supabase table name
 * @param requiredRole - Minimum role required for this operation
 * @param referenceMetadata - Optional reference metadata for deletion checking
 * @param entity - Entity whose access and editable rules are checked; else the one registered for the collection (none: throws at creation)
 * @returns A `(req: Request) => Promise<Response>` handler for Deno.serve
 * @throws {DoNotDevError} `internal` at creation when no entity is passed nor registered
 */
export function createSupabaseDeleteEntity(
  collection: string,
  requiredRole: UserRole,
  referenceMetadata?: ReferenceMetadata,
  entity?: Entity
) {
  const descriptor = writeDescriptorOf(collection, entity);
  const requestSchema = v.object({
    id: v.pipe(v.string(), v.minLength(1)),
  });

  return createSupabaseHandler(
    `delete_${collection}`,
    requestSchema,
    async (data: DeleteEntityRequest, ctx) => {
      const { id } = data;
      const { userRole, supabaseAdmin } = ctx;

      // Below admin the row's owner decides: read the stored row first. Admins skip the read.
      let stored: Record<string, unknown> | undefined;
      if (!hasRoleAccess(userRole, 'admin')) {
        const { data: existing, error: fetchError } = await supabaseAdmin
          .from(collection)
          .select('*')
          .eq('id', id)
          .single();
        if (fetchError || !existing) {
          throw new DoNotDevError('Entity not found', 'not-found');
        }
        stored = mapper.fromBackendRow(existing) as Record<string, unknown>;
      }
      assertCanWrite(descriptor, {
        op: 'delete',
        role: userRole,
        uid: callerUid(ctx),
        stored,
      });

      // G68: Warn when referenceMetadata.incoming is not configured
      if (referenceMetadata && !referenceMetadata.incoming) {
        console.warn(
          `[delete_${collection}] referenceMetadata provided but incoming is undefined — reference check skipped`
        );
      }

      // Check for references to this document
      const references = await findReferences(
        supabaseAdmin,
        collection,
        id,
        referenceMetadata
      );

      // Prevent deletion if required references exist
      const requiredReferences = references.filter((ref) => {
        const metadata = referenceMetadata?.incoming?.find(
          (r) =>
            r.sourceCollection === ref.collection && r.sourceField === ref.field
        );
        return metadata?.required === true;
      });

      if (requiredReferences.length > 0) {
        throw new DoNotDevError(
          'Cannot delete: item is referenced by other entities',
          'permission-denied',
          {
            details: {
              references: requiredReferences,
            },
          }
        );
      }

      // Delete document
      const { error } = await supabaseAdmin
        .from(collection)
        .delete()
        .eq('id', id);

      if (error) {
        throw new DoNotDevError(
          `Failed to delete entity: ${error.message}`,
          'internal'
        );
      }

      return { success: true };
    },
    requiredRole
  );
}
