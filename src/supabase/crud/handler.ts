// packages/functions/src/supabase/crud/handler.ts

/**
 * @fileoverview The request gate of every Supabase CRUD function
 * @description A CRUD function lets every caller in (signed in, anonymous session, guest), its
 * operation's rate limit counted per account, else per client IP (`rateLimitOf`), then runs as
 * the caller (`asCaller`): who may read or write what is the database's (row policies, column
 * grants, the write claim), never a role check here.
 *
 * @version 0.1.0
 * @since 0.6.0
 * @author AMBROISE PARK Consulting
 */

import type * as v from 'valibot';

import type { SecurityContext } from '@donotdev/core/server';

import { createSupabaseHandler } from '../baseFunction.js';
import type { SupabaseHandlerContext } from '../baseFunction.js';
import { rateLimitOf } from './rows.js';
import type { CrudOperation, CrudTarget } from './rows.js';
import type { WriteActor } from './write.js';

/**
 * Options of the CRUD function factories.
 *
 * @version 0.1.0
 * @since 0.6.0
 */
export interface CrudFunctionOptions {
  /**
   * The app's security context (`DndevSecurity`): PII encryption of `security.piiFields`,
   * the audit log of writes and refused rate limits. Required for an entity with PII fields.
   */
  security?: SecurityContext;
}

/**
 * The caller of a CRUD request and its client.
 *
 * @param ctx - The handler context
 * @returns The actor
 */
export function actorOf(ctx: SupabaseHandlerContext): WriteActor {
  return { caller: ctx.principal, db: ctx.supabaseCaller() };
}

/**
 * A CRUD function: the request gate above, then `run` as the caller.
 *
 * @param target - The entity's target
 * @param op - The operation (its rate limit)
 * @param name - The function name (`<op>_<collection>`)
 * @param schema - The request body schema
 * @param run - The operation
 * @returns `(req: Request) => Promise<Response>`
 */
export function crudFunction<TReq, TRes>(
  target: CrudTarget,
  op: CrudOperation,
  name: string,
  schema: v.BaseSchema<unknown, TReq, v.BaseIssue<unknown>>,
  run: (data: TReq, actor: WriteActor, ctx: SupabaseHandlerContext) => Promise<TRes>
): (req: Request) => Promise<Response> {
  const limit = rateLimitOf(target.entity, op);
  return createSupabaseHandler(name, schema, (data, ctx) => run(data, actorOf(ctx), ctx), 'guest', target.security, {
    guests: { rateLimit: limit },
    rateLimit: limit,
  });
}
