/**
 * @fileoverview Write access check wiring for the CRUD server functions.
 * @description The Supabase Edge CRUD functions read and write through the service role and
 *   the Firebase ones through the admin SDK, which bypass the database rules: these functions
 *   are the only enforcement for their writes and reads (the read rule: `readFilterOf`,
 *   `assertCanRead`). This module resolves the entity descriptor once,
 *   when a factory is created, and names the caller for `assertCanWrite` (core/schemas
 *   crud/access), the one write rule shared with the database and the client adapter. One
 *   helper for both backends: no per-backend copy of the rule. It also holds what every
 *   read site of a caller shares (the HTTP CRUD functions and the AI entity capabilities):
 *   the list's ownership filter (`ownershipFilterOf`), the field masking of a returned row
 *   (`visibleRow`), the fields a caller may filter, sort or total on (`assertFieldsReadable`)
 *   and the read audience of a list or total (`assertReadAudience`).
 *
 * @version 0.1.0
 * @since 0.3.9
 * @author AMBROISE PARK Consulting
 */

import type * as v from 'valibot';

import {
  audienceVerdict,
  describeEntity,
  DoNotDevError,
  ERROR_CODES,
  filterVisibleFields,
  getEntityByCollection,
  GUEST_UID,
  guestCaller,
  USER_ROLES,
  isAdminCaller,
  isFieldVisible,
} from '@donotdev/core/server';
import type {
  AnyEntity,
  Caller,
  Entity,
  EntityDescriptor,
  EntityOwnershipConfig,
  UserRole,
} from '@donotdev/core/server';

/**
 * The caller of a CRUD operation, as the server function's context names it: the account id
 * (`GUEST_UID` for a guest) and the role (`app_metadata.role` of the session's user, `'user'`
 * when unset; `'guest'` without a session).
 *
 * @version 0.1.0
 * @since 0.5.0
 */
export interface CrudCaller {
  uid: string;
  userRole: UserRole;
}

/**
 * Whether a value is an entity from `defineEntity` (a collection and fields): how an app's
 * `import * as entities` module is read (CRUD function registration, AI entity capabilities).
 *
 * @param value - Any export of the app's entities module
 * @returns True for an entity
 *
 * @version 0.1.0
 * @since 0.5.0
 */
export function isEntity(value: unknown): value is Entity {
  return typeof value === 'object' && value !== null && 'collection' in value && 'fields' in value;
}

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
  return describeEntity(entityOf(collection, entity));
}

/**
 * The entity a CRUD factory serves: the one passed, else the one `defineEntity` registered for
 * the collection. The factories use it for what the descriptor does not hold (the read schema
 * for field masking, the ownership).
 *
 * @param collection - Collection / table name of the factory
 * @param entity - Entity passed to the factory
 * @returns The entity
 * @throws {DoNotDevError} `internal` when no entity is passed nor registered for the collection
 *
 * @version 0.1.0
 * @since 0.5.0
 */
export function entityOf(collection: string, entity?: AnyEntity | Entity): AnyEntity | Entity {
  const resolved = entity ?? getEntityByCollection(collection);
  if (!resolved) {
    throw new DoNotDevError(
      `No entity registered for collection '${collection}': pass the entity to the CRUD function factory (createSchemas(entity) needs defineEntity) so its access and editable rules are checked`,
      'internal'
    );
  }
  return resolved;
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
  return ctx.userRole === USER_ROLES.GUEST || ctx.uid === GUEST_UID ? null : ctx.uid;
}

/**
 * The core {@link Caller} of a backend that knows only the account id and the role (Firebase
 * callables, the Vercel, GraphQL and REST-CRUD server aids): the lowest tier and no tenant, so
 * tier and tenant rules refuse it (fail closed; an adapter that cannot enforce them refuses
 * such entities at deploy, `unenforceable`).
 *
 * @param ctx - Account id (`GUEST_UID` / `'guest'` for none) and role
 * @returns The caller
 *
 * @version 0.1.0
 * @since 0.5.0
 */
export function roleCaller(ctx: CrudCaller): Caller {
  const uid = callerUid(ctx);
  return uid === null ? guestCaller() : { ...guestCaller(), uid, role: ctx.userRole };
}

/**
 * A stored row as this caller may see it: only the fields whose visibility admits the caller
 * on this row (rule 9, the entity's `visibility`; owner and tenant rules read the owner and
 * tenant fields the schema's metadata names). What every read of a caller returns.
 *
 * @param row - The row, keyed by entity field name
 * @param schema - The entity's read schema (`createSchemas(entity).get`: visibility metadata)
 * @param caller - The caller
 * @returns The visible fields of the row
 *
 * @version 0.2.0
 * @since 0.5.0
 */
export function visibleRow(
  row: Record<string, unknown>,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- why: the CRUD factories' schema parameter type (any output type)
  schema: v.BaseSchema<unknown, any, v.BaseIssue<unknown>>,
  caller: Caller
): Record<string, unknown> {
  return filterVisibleFields(row, schema, caller);
}

/**
 * Refuses a list or total read the entity's read audience refuses this caller outright
 * (`audienceVerdict` `no`) when no row could be the caller's own (no owner fields: owners read
 * their rows whatever the audience). A `row` verdict (owner or tenant rules) is decided per row
 * (`readAccessRefusal`) or by the owner and tenant filters of the query.
 *
 * @param descriptor - `describeEntity(entity)`
 * @param caller - The caller
 * @throws {DoNotDevError} `permission-denied`, `details: { collection, reason: 'audience' }`
 *
 * @version 0.1.0
 * @since 0.6.0
 */
export function assertReadAudience(descriptor: EntityDescriptor, caller: Caller): void {
  const { access } = descriptor;
  if (access.owners.length > 0) return;
  if (audienceVerdict(access.audience.read, caller, access) !== 'no') return;
  throw new DoNotDevError('Not allowed', ERROR_CODES.PERMISSION_DENIED, {
    details: { collection: descriptor.collection, reason: 'audience' },
  });
}

/**
 * The ownership filter of a list read below admin (`ownership`): a card list (`listCard`)
 * keeps the rows of the public condition (`ownership.publicCondition`), any other list the
 * caller's own rows (the first owner field holding the caller's id). Nothing for an admin or
 * an entity without ownership. The read rule (`readFilterOf`) comes on top.
 *
 * @param ownership - The entity's ownership
 * @param caller - The caller
 * @param listCard - A public card list rather than the caller's list
 * @returns Where clauses, keyed by entity field name
 *
 * @version 0.1.0
 * @since 0.5.0
 */
export function ownershipFilterOf(
  ownership: EntityOwnershipConfig | undefined,
  caller: Caller,
  listCard: boolean
): { field: string; operator: string; value: unknown }[] {
  if (!ownership || isAdminCaller(caller)) return [];
  if (listCard && ownership.publicCondition && ownership.publicCondition.length > 0)
    return ownership.publicCondition.map((c) => ({ field: c.field, operator: c.op, value: c.value }));
  const owner = ownership.ownerFields[0];
  return !listCard && owner !== undefined ? [{ field: owner, operator: '==', value: caller.uid }] : [];
}

/**
 * Refuses a read naming a field the caller does not see (`visibility`, rule 9): a filter, a
 * sort or a total over it would disclose its values. Owner and tenant visibilities are per
 * row: refused, unless `row` holds what every row of the read has in common (the owner filter
 * of the caller's own list). `hidden` ones are always refused, except `id` (every row's key);
 * a name the entity does not have too.
 *
 * @param descriptor - `describeEntity(entity)`
 * @param fields - The fields the read filters, sorts or totals on
 * @param caller - The caller
 * @param row - The owner and tenant values every row of the read holds
 * @throws {DoNotDevError} `permission-denied`, `details: { collection, field }`
 *
 * @version 0.2.0
 * @since 0.5.0
 */
export function assertFieldsReadable(
  descriptor: EntityDescriptor,
  fields: Iterable<string>,
  caller: Caller,
  row?: Record<string, unknown>
): void {
  for (const field of fields) {
    if (field === 'id') continue;
    const described = descriptor.fields[field];
    if (described && isFieldVisible(described.visibleAt, caller, row, descriptor.access)) continue;
    throw new DoNotDevError('Not allowed', ERROR_CODES.PERMISSION_DENIED, {
      details: { collection: descriptor.collection, field },
    });
  }
}
