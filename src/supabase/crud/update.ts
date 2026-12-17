// packages/functions/src/supabase/crud/update.ts

/**
 * @fileoverview Supabase function updating an entity row as its caller
 * @description The write pipeline (`updateRow`: MFA, the CRUD rules on the stored row, unique
 * keys, PII, audit fields, the write as the caller, audit log), once per idempotency key.
 *
 * @version 0.2.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import { GUEST_UID, IDEMPOTENCY_KEY_HEADER } from '@donotdev/core/server';
import type { AnyEntity } from '@donotdev/core/server';

import { idempotent, readIdempotencyKey } from '../../shared/idempotency/index.js';
import { supabaseIdempotencyKeys } from '../utils/idempotency.js';
import { crudFunction } from './handler.js';
import type { CrudFunctionOptions } from './handler.js';
import { crudTargetOf } from './rows.js';
import { updateRow } from './write.js';

/** Request payload for updating an entity by ID with optional idempotency. */
export type UpdateEntityRequest = {
  id: string;
  payload: Record<string, unknown>;
  idempotencyKey?: string;
};

/**
 * Creates the `update_<collection>` function of an entity. A retry with the same key replays
 * the result (the row as the caller reads it).
 *
 * @param entity - The entity
 * @param options - The app's security context (PII, audit)
 * @returns A `(req: Request) => Promise<Response>` handler for Deno.serve
 * @throws {DoNotDevError} `internal` at creation for an entity with PII fields and no security context
 *
 * @version 0.2.0
 * @since 0.5.0
 */
export function createSupabaseUpdateEntity(entity: AnyEntity, options: CrudFunctionOptions = {}) {
  const target = crudTargetOf(entity, options.security);
  const name = `update_${target.collection}`;
  return crudFunction(
    target,
    'update',
    name,
    v.object({
      id: v.pipe(v.string(), v.minLength(1)),
      payload: v.record(v.string(), v.unknown()),
      idempotencyKey: v.optional(v.string()),
    }),
    async (data: UpdateEntityRequest, actor, ctx) => {
      const key = readIdempotencyKey(ctx.headers.get(IDEMPOTENCY_KEY_HEADER), data);
      const scope = { caller: actor.caller.uid ?? GUEST_UID, operation: name, key, input: { id: data.id, payload: data.payload } };
      return idempotent(supabaseIdempotencyKeys(), scope, () => updateRow(target, actor, data.id, data.payload));
    }
  );
}
