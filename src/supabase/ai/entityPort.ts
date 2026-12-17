// packages/functions/src/supabase/ai/entityPort.ts

/**
 * @fileoverview The Supabase entity port of the AI entity verbs (`supabaseEntityPort`)
 * @description The `EntityPort` (`shared/ai/entities/port.ts`) on the Supabase CRUD service's
 * own operations, in process: `listEntities`, `readRow` and `updateRow` are the bodies of the
 * `list_`, `get_` and `update_` functions, so a capability and a CRUD call of the same caller
 * apply the same rules. Every read and write runs as the call's caller (`asCaller`), so the
 * database enforces the entity's rules whoever asks:
 * - the request's own caller (a session, a visitor of a widget, a guest): the request's client
 *   (`supabaseCaller`); a call naming no one: the guest;
 * - another user (an approved AI task's requester, an app's `resolveCaller` naming an account):
 *   that user read now (`callerById`: role, effective tier), then a client acting as them.
 * No role check and no field mask here: a row the caller may not read is `not-found`, a column
 * it may not read or filter on is `permission-denied`, a write the database refuses too.
 *
 * @version 0.2.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import { DoNotDevError, encodeKeysetCursor, ERROR_CODES } from '@donotdev/core/server';
import type { AnyEntity, SecurityContext } from '@donotdev/core/server';

import type { EntityFilter, EntityPort, EntityPortCall, EntityRow } from '../../shared/ai/entities/port.js';
import { callerById } from '../auth/databaseRole.js';
import type { SupabaseHandlerContext } from '../baseFunction.js';
import { asCaller, GUEST_SESSION } from '../caller.js';
import { listEntities } from '../crud/list.js';
import { crudTargetOf } from '../crud/rows.js';
import type { CrudTarget } from '../crud/rows.js';
import { readRow, updateRow } from '../crud/write.js';
import type { WriteActor } from '../crud/write.js';

/** The CRUD where clauses of the capability filters. */
function whereOf(filters: readonly EntityFilter[]): [string, string, unknown][] {
  return filters.map((f) => [f.field, f.op, f.value]);
}

/**
 * The caller of one port operation and its client: the request's own (its `principal`), else
 * the named user read now.
 */
async function actorOf(call: EntityPortCall<SupabaseHandlerContext>): Promise<WriteActor> {
  const { caller, platform } = call;
  if (caller.sub === platform.principal.uid) return { caller: platform.principal, db: platform.supabaseCaller() };
  const session = caller.sub === null ? GUEST_SESSION : await callerById(caller.sub);
  return { caller: session.caller, db: asCaller(session) };
}

/**
 * The Supabase entity port (see the file header). Pass it to `entityCapabilities`.
 *
 * @param options - The app's security context (PII of the entities)
 * @returns The port, on the request context of the `ai` function (`SupabaseHandlerContext`)
 *
 * @example
 * ```typescript
 * const entityAI = entityCapabilities(entities, { port: supabaseEntityPort(), tables: { products: { verbs: ['browse'], when } }, locales });
 * ```
 */
export function supabaseEntityPort(options: { security?: SecurityContext } = {}): EntityPort<SupabaseHandlerContext> {
  const built = new WeakMap<AnyEntity, CrudTarget>();
  const targetOf = (entity: AnyEntity): CrudTarget => {
    let found = built.get(entity);
    if (!found) {
      found = crudTargetOf(entity, options.security);
      built.set(entity, found);
    }
    return found;
  };

  return {
    async search(entity, input, call) {
      const { after, limit } = input.page;
      const fields = input.fields ?? entity.listFields;
      const { items } = await listEntities(
        targetOf(entity),
        await actorOf(call),
        {
          where: whereOf(input.where),
          orderBy: [[input.orderBy.field, input.orderBy.direction]],
          limit,
          ...(after ? { startAfterCursor: encodeKeysetCursor(after) } : {}),
        },
        fields?.length ? fields : undefined
      );
      // why: every listed row carries its id (the select always reads it)
      return items as EntityRow[];
    },

    async get(entity, input, call) {
      const row = await readRow(targetOf(entity), await actorOf(call), input.id);
      if (!row) throw new DoNotDevError('Entity not found', ERROR_CODES.NOT_FOUND);
      // why: a read row carries its id
      return row as EntityRow;
    },

    async update(entity, input, call) {
      const row = await updateRow(targetOf(entity), await actorOf(call), input.id, { ...input.values });
      return { ...row, id: String(row.id) };
    },
  };
}
