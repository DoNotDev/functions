// packages/functions/src/supabase/crud/create.ts

/**
 * @fileoverview Supabase function creating an entity row as its caller
 * @description The write pipeline (`createRow`: MFA, the CRUD rules, unique keys, PII, audit
 * fields, the write as the caller, audit log), once per idempotency key.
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
import { createRow } from './write.js';

/** Request payload for creating an entity with optional idempotency. */
export type CreateEntityRequest = {
  payload: Record<string, unknown>;
  idempotencyKey?: string;
};

/**
 * Creates the `create_<collection>` function of an entity. A retry with the same key
 * (`Idempotency-Key` header, else body `idempotencyKey`) replays the result.
 *
 * @param entity - The entity
 * @param options - The app's security context (PII, audit)
 * @returns A `(req: Request) => Promise<Response>` handler for Deno.serve
 * @throws {DoNotDevError} `internal` at creation for an entity with PII fields and no security context
 *
 * @version 0.2.0
 * @since 0.5.0
 */
export function createSupabaseCreateEntity(entity: AnyEntity, options: CrudFunctionOptions = {}) {
  const target = crudTargetOf(entity, options.security);
  const name = `create_${target.collection}`;
  return crudFunction(
    target,
    'create',
    name,
    v.object({ payload: v.record(v.string(), v.unknown()), idempotencyKey: v.optional(v.string()) }),
    async (data: CreateEntityRequest, actor, ctx) => {
      const key = readIdempotencyKey(ctx.headers.get(IDEMPOTENCY_KEY_HEADER), data);
      const scope = { caller: actor.caller.uid ?? GUEST_UID, operation: name, key, input: data.payload };
      return idempotent(supabaseIdempotencyKeys(), scope, () => createRow(target, actor, data.payload));
    }
  );
}
