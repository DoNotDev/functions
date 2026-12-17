// packages/functions/src/supabase/registerCrudFunctions.ts

/**
 * @fileoverview Auto-register CRUD handlers from entities for Supabase Edge Functions
 * @description Utility to automatically generate CRUD Edge Function handlers for all entities
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import type { Entity } from '@donotdev/core/server';

import { isEntity } from '../shared/crud/access.js';
import {
  createSupabaseGetEntity,
  createSupabaseCreateEntity,
  createSupabaseUpdateEntity,
  createSupabaseDeleteEntity,
  createSupabaseListEntities,
  createSupabaseAggregateEntities,
  createSupabaseBulkEntity,
  createSupabaseUploadFunctions,
} from './crud/index.js';
import type { CrudFunctionOptions } from './crud/index.js';
import { createEdgeFunction } from './edgeFunction.js';

type SupabaseHandler = (req: Request) => Promise<Response>;

interface CrudHandlers {
  handlers: Record<string, SupabaseHandler>;
  serve: (req: Request) => Promise<Response>;
}

/**
 * Create CRUD handlers for all entities (Supabase Edge Functions): per entity `get_`, `list_`,
 * `listCard_`, `aggregate_`, and unless it is a read-only view `create_`, `update_`, `delete_`,
 * `bulk_<collection>`; per bucket an upload field names `upload_` and `removeUpload_<bucket>`.
 * Returns handlers object + serve dispatcher function. Every handler runs as its caller: the
 * database's generated rules decide who reads and writes what.
 *
 * @param entities - Object of { key: Entity } (from `import * as entities from 'entities'`)
 * @param options - The app's security context (PII encryption, audit); required when an entity declares `security.piiFields`
 * @returns Object with handlers and serve dispatcher
 *
 * @example
 * ```typescript
 * import * as entities from '../_shared/entities.ts';
 * import { createSupabaseCrudFunctions } from '@donotdev/functions/supabase';
 *
 * const { serve } = createSupabaseCrudFunctions(entities, { security });
 * Deno.serve(serve);
 * ```
 */
export function createSupabaseCrudFunctions(
  entities: Record<string, Entity | unknown>,
  options: CrudFunctionOptions = {}
): CrudHandlers {
  const handlers: Record<string, SupabaseHandler> = {};
  const defined = Object.values(entities).filter(isEntity);

  for (const value of defined) {
    const col = value.collection;
    handlers[`get_${col}`] = createSupabaseGetEntity(value, options);
    handlers[`list_${col}`] = createSupabaseListEntities(value, false, options);
    handlers[`listCard_${col}`] = createSupabaseListEntities(value, true, options);
    handlers[`aggregate_${col}`] = createSupabaseAggregateEntities(value, options);
    // A read-only view entity has no write functions (a call is `Unknown function`)
    if (value.view !== undefined) continue;
    handlers[`create_${col}`] = createSupabaseCreateEntity(value, options);
    handlers[`update_${col}`] = createSupabaseUpdateEntity(value, options);
    handlers[`delete_${col}`] = createSupabaseDeleteEntity(value, options);
    handlers[`bulk_${col}`] = createSupabaseBulkEntity(value, options);
  }
  // The upload functions of the buckets the entities' upload fields name
  Object.assign(handlers, createSupabaseUploadFunctions(defined, options));

  /**
   * Serve dispatcher: CORS via createEdgeFunction, then routes by _functionName.
   * Auth is NOT checked here (requireAuth: false): each handler verifies the token and runs
   * as its caller.
   */
  const serve = createEdgeFunction(
    async (req, ctx) => {
      const body = await req.json().catch(() => ({}));
      const functionName = (body as Record<string, unknown>)
        ._functionName as string;

      if (!functionName) {
        return ctx.error('Missing _functionName in request body', 400);
      }

      const handler = handlers[functionName];
      if (!handler) {
        return ctx.error(`Unknown function: ${functionName}`, 404);
      }

      // Remove _functionName from body before passing to handler
      const { _functionName, ...handlerData } = body as Record<string, unknown>;

      // Create new request with cleaned body
      const handlerReq = new Request(req.url, {
        method: req.method,
        headers: req.headers,
        body: JSON.stringify(handlerData),
      });

      return handler(handlerReq);
    },
    { requireAuth: false }
  );

  return { handlers, serve };
}
