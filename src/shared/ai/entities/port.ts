// packages/functions/src/shared/ai/entities/port.ts

/**
 * @fileoverview The entity port: what a provider gives the entity verbs
 * @description The entity verbs (`entityCapabilities`) only describe and validate; every
 * read and write goes through this port, implemented once per provider on its own CRUD code,
 * with the same rules as its CRUD functions. Provider free: no Supabase, Firebase or Postgres
 * type. A port receives the call's caller and the adapter's request context; it resolves the
 * caller's CRUD role from that context (never from the client), and on each operation:
 *   - refuses a guest, and a role below the operation's `access` role (`access.read`, or
 *     `access.update` for `update`), as the CRUD functions' gate does; below `access.read`, a
 *     caller still reads its own rows of an entity with owners (`ownership`), never another's
 *     (CRUD `get`'s rule: « below access.read, not an owner » is the refusal);
 *   - refuses a filter, sort or search naming a field the role does not see
 *     (`assertFieldsReadable`);
 *   - reads below admin only the rows the CRUD read rule gives the caller (`readFilterOf`,
 *     `assertCanRead`, the list's ownership filter, `ownershipFilterOf`) and returns only the
 *     fields the caller sees (`visibleRow`);
 *   - writes through the CRUD update rules (`assertCanWrite`: role, owner, each field's
 *     `editable`; `prepareUpdate` validation; unique keys; the audit fields) and returns the row
 *     as the caller sees it.
 * Errors are the CRUD functions' (`DoNotDevError`: `permission-denied`, `not-found`,
 * `invalid-argument` with `details.validationErrors`, `already-exists`); the capabilities turn
 * them into results. Supabase: `supabaseEntityPort` (`supabase/ai/entityPort.ts`). Firebase has
 * none yet: it implements this interface on `firebase/crud` (which applies the shared read rule
 * since commit 4c2dea648) once a Firebase AI adapter exists; its reads need D15 first (get and
 * list skip the role and owner checks).
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import type { AnyEntity } from '@donotdev/core/server';

import type { CapabilityContext } from '../capabilities/define.js';
import type { PageRequest } from '../capabilities/paging.js';

/** Comparisons a `browse` filter may use: the CRUD query vocabulary the list function applies. */
export const ENTITY_FILTER_OPERATORS = ['==', '!=', '<', '<=', '>', '>=', 'in'] as const;

/**
 * A comparison of a filter: one of {@link ENTITY_FILTER_OPERATORS}, or `array-contains-any`
 * (a multiselect holding one of the values: a table's own `where`).
 */
export type EntityFilterOperator = (typeof ENTITY_FILTER_OPERATORS)[number] | 'array-contains-any';

/** One filter: the rows whose `field` compares to `value` (`in`, `array-contains-any`: a list). */
export interface EntityFilter {
  field: string;
  op: EntityFilterOperator;
  value: unknown;
}

/** A search: filters, one order, a keyset page. */
export interface EntitySearch {
  where: readonly EntityFilter[];
  /** The order the page and its cursor follow (ids ascend as the tie-break). */
  orderBy: { field: string; direction: 'asc' | 'desc' };
  /** At most `limit` rows after the cursor's row (`readPage` asks one more than the page). */
  page: PageRequest;
  /** The fields read, of those the caller sees (absent: the entity's list fields). */
  fields?: readonly string[];
}

/** An update: the row id and the sent fields (entity field names; `null` clears one). */
export interface EntityUpdate {
  id: string;
  values: Readonly<Record<string, unknown>>;
}

/** A row as the caller sees it: its id and the fields its role (and ownership) shows. */
export type EntityRow = { id: string } & Readonly<Record<string, unknown>>;

/** What a port reads of a call: who calls (`caller.sub`) and the adapter's request context. */
export type EntityPortCall<P> = Pick<CapabilityContext<P>, 'caller' | 'platform'>;

/**
 * A provider's CRUD for the entity capabilities (see the file header for the rules every
 * implementation applies).
 *
 * @template P - The adapter's request context (`AIDefinition` platform)
 */
export interface EntityPort<P> {
  /** The page of rows (at most `page.limit`), in order, after the cursor's row. */
  search(entity: AnyEntity, input: EntitySearch, call: EntityPortCall<P>): Promise<EntityRow[]>;
  /** One row; `not-found` when missing or hidden from the caller (another's, below `access.read`). */
  get(entity: AnyEntity, input: { id: string }, call: EntityPortCall<P>): Promise<EntityRow>;
  /** The updated row as the caller sees it. */
  update(entity: AnyEntity, input: EntityUpdate, call: EntityPortCall<P>): Promise<EntityRow>;
}
