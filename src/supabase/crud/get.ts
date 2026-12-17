// packages/functions/src/supabase/crud/get.ts

/**
 * @fileoverview Supabase function reading one entity row as its caller
 * @description The row is read with the caller's client (`asCaller`): the database's policies
 * decide whether the caller reads it (`not-found` otherwise) and its grants which fields.
 *
 * @version 0.2.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import { DoNotDevError, ERROR_CODES } from '@donotdev/core/server';
import type { AnyEntity } from '@donotdev/core/server';

import { crudFunction } from './handler.js';
import type { CrudFunctionOptions } from './handler.js';
import { crudTargetOf } from './rows.js';
import { readRow } from './write.js';

/** Request payload for retrieving a single entity by ID. */
export type GetEntityRequest = { id: string };

/**
 * Creates the `get_<collection>` function of an entity.
 *
 * @param entity - The entity
 * @param options - The app's security context (PII)
 * @returns A `(req: Request) => Promise<Response>` handler for Deno.serve
 * @throws {DoNotDevError} `internal` at creation for an entity with PII fields and no security context
 *
 * @version 0.2.0
 * @since 0.5.0
 */
export function createSupabaseGetEntity(entity: AnyEntity, options: CrudFunctionOptions = {}) {
  const target = crudTargetOf(entity, options.security);
  return crudFunction(
    target,
    'read',
    `get_${target.collection}`,
    v.object({ id: v.pipe(v.string(), v.minLength(1)) }),
    async (data: GetEntityRequest, actor) => {
      const row = await readRow(target, actor, data.id);
      if (!row) throw new DoNotDevError('Entity not found', ERROR_CODES.NOT_FOUND);
      return row;
    }
  );
}
