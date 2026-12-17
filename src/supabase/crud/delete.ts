// packages/functions/src/supabase/crud/delete.ts

/**
 * @fileoverview Supabase function deleting an entity row as its caller
 * @description `deleteRow`: MFA, then the delete as the caller (soft for an entity with owners
 * or a tenant scope), the audit log. A row other rows still reference is refused by the
 * database's foreign keys (`failed-precondition`).
 *
 * @version 0.2.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import type { AnyEntity } from '@donotdev/core/server';

import { crudFunction } from './handler.js';
import type { CrudFunctionOptions } from './handler.js';
import { crudTargetOf } from './rows.js';
import { deleteRow } from './write.js';

/** Request payload for deleting a single entity by ID. */
export type DeleteEntityRequest = { id: string };

/**
 * Creates the `delete_<collection>` function of an entity.
 *
 * @param entity - The entity
 * @param options - The app's security context (audit)
 * @returns A `(req: Request) => Promise<Response>` handler for Deno.serve
 * @throws {DoNotDevError} `internal` at creation for an entity with PII fields and no security context
 *
 * @version 0.2.0
 * @since 0.5.0
 */
export function createSupabaseDeleteEntity(entity: AnyEntity, options: CrudFunctionOptions = {}) {
  const target = crudTargetOf(entity, options.security);
  return crudFunction(
    target,
    'delete',
    `delete_${target.collection}`,
    v.object({ id: v.pipe(v.string(), v.minLength(1)) }),
    async (data: DeleteEntityRequest, actor) => {
      await deleteRow(target, actor, data.id);
      return { success: true };
    }
  );
}
