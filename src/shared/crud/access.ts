// packages/functions/src/shared/crud/access.ts

/**
 * @fileoverview Write access check wiring for the CRUD server functions.
 * @description The Supabase Edge CRUD functions read and write through the service role and
 *   the Firebase ones through the admin SDK, which bypass the database rules: these functions
 *   are the only enforcement for their writes and reads (the read rule: `readFilterOf`,
 *   `assertCanRead`). This module resolves the entity descriptor once,
 *   when a factory is created, and names the caller for `assertCanWrite` (core/schemas
 *   crud/access), the one write rule shared with the database and the client adapter. One
 *   helper for both backends: no per-backend copy of the rule.
 *
 * @version 0.1.0
 * @since 0.3.9
 * @author AMBROISE PARK Consulting
 */

import {
  describeEntity,
  DoNotDevError,
  getEntityByCollection,
  GUEST_UID,
} from '@donotdev/core/server';
import type { AnyEntity, Entity, EntityDescriptor } from '@donotdev/core/server';

/**
 * Entity descriptor a CRUD factory checks its reads and writes against (`assertCanWrite`,
 * `readFilterOf`, `assertCanRead`).
 *
 * Call it once when the factory is created (a missing entity fails at boot, not per request).
 *
 * @param collection - Collection / table name of the factory
 * @param entity - Entity passed to the factory; else the one `defineEntity` registered for the collection
 * @returns `describeEntity(entity)`
 * @throws {DoNotDevError} `internal` when no entity is passed nor registered for the collection
 *
 * @version 0.1.0
 * @since 0.3.9
 */
export function writeDescriptorOf(
  collection: string,
  entity?: AnyEntity | Entity
): EntityDescriptor {
  const resolved = entity ?? getEntityByCollection(collection);
  if (!resolved) {
    throw new DoNotDevError(
      `No entity registered for collection '${collection}': pass the entity to the CRUD function factory (createSchemas(entity) needs defineEntity) so its access and editable rules are checked`,
      'internal'
    );
  }
  return describeEntity(resolved);
}

/**
 * Caller id for the write check: `null` for a guest (role `guest`, or the guest uid:
 * Supabase `GUEST_UID`, Firebase `'guest'` without auth), else the account id.
 *
 * @param ctx - Handler context (`uid`, `userRole`), Supabase or Firebase
 * @returns The account id, or `null` for a guest
 *
 * @version 0.1.0
 * @since 0.3.9
 */
export function callerUid(ctx: { uid: string; userRole: string }): string | null {
  return ctx.userRole === 'guest' || ctx.uid === GUEST_UID ? null : ctx.uid;
}
