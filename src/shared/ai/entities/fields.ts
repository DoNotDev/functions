// packages/functions/src/shared/ai/entities/fields.ts

/**
 * @fileoverview An entity's fields as the entity verbs see them, and their per-table schemas
 * @description Derived once per table from `describeEntity` (the one interpretation of the field
 * configuration), the entity's `listFields` and its card fields (`listCardFields`):
 *   - read: every field not `hidden` (a row's `id` always); `browse` returns the list fields
 *     (`listFields`, the admin table's columns) when the entity sets them, like the CRUD list;
 *     `search` returns and reads those, the card fields (what a customer reads of a row) and the
 *     prices (`PRICE_FIELD_TYPES`), each for the callers who may read it;
 *   - filter and sort (`browse`): scalar fields (not `json`) whose visibility is a level (not
 *     `owner`, which is per row), within the list fields when set (the CRUD list's allowlist,
 *     `status` and `id` included). Sorting needs a value on every row (required, not a boolean:
 *     the keyset cursor holds a string or a number) or the id. Without an asked order, the
 *     entity's own (`defaultSort`, as the CRUD list) when `browse` may filter on its field and
 *     every reader of the table sees it (the page cursor carries its value), else the id;
 *   - choices (`search`'s criteria): the fields `search` reads with options (select, radio, multiselect)
 *     that every reader of the table sees (visible to its lowest reader: the lowest role of the
 *     read audience, `user` at least, the free tier, no tenant; none for a server-only
 *     table), the `filter.wildcard`
 *     value (« matches every option ») apart; texts (`search`'s rank): the fields `search` reads
 *     of kind text, and its lists of texts (`field-array`); prices: every readable price field;
 *   - update: fields a role edits as an input (write class `user`, an `editable` role rule, not
 *     derived), never a password. The CRUD write check decides at run time which of them the
 *     caller's role may change.
 * The verbs' published input schemas are generic (the table a picklist, a filter's field a
 * string, an update's fields a record): each call is validated again here against the table's
 * own schema ({@link browseQuerySchema}, {@link updateFieldsSchema}), its issues at the call's
 * paths. Which fields a caller sees and filters on is decided per call by the port
 * (`visibleRow`, `assertFieldsReadable`).
 *
 * @version 0.2.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import { describeEntity, getListCardFieldNames, guestCaller, hasRoleAccess, isFieldVisible, PRICE_FIELD_TYPES, USER_ROLES } from '@donotdev/core/server';
import type { AnyEntity, Caller, EntityDescriptor, ValueKind } from '@donotdev/core/server';

import { ENTITY_FILTER_OPERATORS } from './port.js';

/** Kinds a filter or a sort compares (`json` values are not). */
const SCALAR_KINDS: ReadonlySet<ValueKind> = new Set([
  'text',
  'number',
  'integer',
  'boolean',
  'date',
  'time',
  'timestamp',
  'ref',
]);

/** Field types whose options are `search`'s criteria, and whether a row holds several. */
const CHOICE_TYPES: Readonly<Record<string, boolean>> = { select: false, radio: false, multiselect: true };

/** The JavaScript type a filter value of each scalar kind has. */
const FILTER_VALUE_TYPE: Readonly<Record<ValueKind, 'string' | 'number' | 'boolean' | null>> = {
  text: 'string',
  number: 'number',
  integer: 'number',
  boolean: 'boolean',
  date: 'string',
  time: 'string',
  timestamp: 'string',
  ref: 'string',
  json: null,
  vector: null,
};

/** Most filters of one call. */
export const WHERE_MAX = 20;

/** Longest row id. */
const ID_MAX = 128;

/** A row id, as every input names one. */
export const IdSchema = v.pipe(v.string(), v.minLength(1), v.maxLength(ID_MAX));

/** A filter value: a scalar, or a list of them (`in`). */
const Scalar = v.union([v.string(), v.number(), v.boolean()]);
export const FilterValue = v.union([Scalar, v.pipe(v.array(Scalar), v.minLength(1), v.maxLength(100))]);

/** A choice field `search` reads criteria on: its options and whether a row holds several. */
export interface ChoiceField {
  name: string;
  /** The values a visitor may ask for (the wildcard left out). */
  options: readonly { value: string; label: string }[];
  /** A multiselect (an array of values): a row matches when it holds one of the values asked. */
  multiple: boolean;
  /** The stored value meaning « every option » (`filter.wildcard`), matched with any criterion. */
  wildcard?: string;
}

/** An entity's fields per use (see the file header). */
export interface EntityFields {
  readonly entity: AnyEntity;
  readonly descriptor: EntityDescriptor;
  /** Fields a read may return (not `hidden`), in entity order. */
  readonly readable: readonly string[];
  /** Fields `browse` returns: the list fields when set, else every readable one. */
  readonly listed: readonly string[];
  /** Fields `search` reads and returns: `listed`, then the card fields and the prices not in it. */
  readonly searched: readonly string[];
  /** Fields `browse` may filter on (within the list fields when set, `status` included). */
  readonly listFilterable: readonly string[];
  /** Fields `browse` may sort on (`id` first). */
  readonly sortable: readonly string[];
  /** `browse`'s order when the call asks for none (see the file header). */
  readonly defaultOrder: { readonly field: string; readonly direction: 'asc' | 'desc' };
  /** Fields `update` may send. */
  readonly editable: readonly string[];
  /** `search`'s criteria fields. */
  readonly choices: readonly ChoiceField[];
  /** Text and `field-array` fields of `searched`: what `search`'s rank and Jev read of a row (with the choices). */
  readonly texts: readonly string[];
  /** Price fields (`PRICE_FIELD_TYPES`), listed or not: Jev reads them too, a budget may mean any of them. */
  readonly prices: readonly string[];
  /** The value options of each field that has them (stored value → its label key). */
  readonly options: Readonly<Record<string, readonly { value: string; label: string }[]>>;
}

/**
 * The lowest reader of a table (see the file header): the lowest role its read audience
 * names (`user` at least: a guest never reads through the port), the free tier, no tenant.
 * Null for a server-only table (no reader).
 */
function lowestReader(descriptor: EntityDescriptor): Caller | null {
  const rules = descriptor.access.audience.read;
  if (rules.length === 0) return null;
  const lowest = rules
    .map((rule) => rule.role ?? USER_ROLES.GUEST)
    .reduce((a, b) => (hasRoleAccess(b, a) ? a : b));
  const role = hasRoleAccess(lowest, USER_ROLES.USER) ? lowest : USER_ROLES.USER;
  return { ...guestCaller(), role };
}

function optionsOf(entity: AnyEntity, name: string): { value: string; label: string }[] {
  const options = (entity.fields[name]?.validation as { options?: unknown } | undefined)?.options;
  if (!Array.isArray(options)) return [];
  return options.flatMap((o: unknown) =>
    typeof o === 'object' && o !== null && 'value' in o && 'label' in o && typeof o.label === 'string'
      ? [{ value: String(o.value), label: o.label }]
      : []
  );
}

/**
 * The fields of an entity per use by the entity verbs (see the file header).
 *
 * @param entity - An entity from `defineEntity`
 * @returns Its fields per use
 */
export function entityFields(entity: AnyEntity): EntityFields {
  const descriptor = describeEntity(entity);
  const all = Object.keys(descriptor.fields);
  const field = (name: string) => descriptor.fields[name]!;
  const readable = all.filter((name) => field(name).visibleAt !== 'hidden');
  const lists = (entity.listFields ?? []).filter((name) => readable.includes(name));
  const listed = lists.length > 0 ? lists : readable;
  const cards = getListCardFieldNames(entity).filter((name) => readable.includes(name) && !listed.includes(name));
  const prices = readable.filter((name) => PRICE_FIELD_TYPES.has(entity.fields[name]?.type ?? ''));
  const searched = [...new Set([...listed, ...cards, ...prices])];
  const filterable = readable.filter(
    (name) => field(name).visibleAt !== 'owner' && SCALAR_KINDS.has(field(name).value.kind)
  );
  // the CRUD list's allowlist: its list fields, `status` and `id`
  const inList = (name: string) => lists.length === 0 || lists.includes(name) || name === 'status';
  const listFilterable = filterable.filter(inList);
  const sortable = [
    'id',
    ...listFilterable.filter(
      (name) => (lists.length === 0 || lists.includes(name)) && field(name).required === 'always' && field(name).value.kind !== 'boolean'
    ),
  ];
  const options: Record<string, { value: string; label: string }[]> = {};
  for (const name of all) {
    const list = optionsOf(entity, name);
    if (list.length > 0) options[name] = list;
  }
  // every reader of the table sees a criterion field (a guest never reads: the port refuses one)
  const reader = lowestReader(descriptor);
  const own = entity.defaultSort;
  const defaultOrder =
    own && reader && listFilterable.includes(own.field) && isFieldVisible(field(own.field).visibleAt, reader)
      ? { field: own.field, direction: own.direction ?? ('asc' as const) }
      : { field: 'id', direction: 'asc' as const };
  const choices = searched.flatMap((name): ChoiceField[] => {
    const config = entity.fields[name];
    const multiple = config ? CHOICE_TYPES[config.type] : undefined;
    if (multiple === undefined || !options[name] || !reader || !isFieldVisible(field(name).visibleAt, reader)) return [];
    const wildcard = config?.filter?.wildcard;
    return [
      {
        name,
        options: options[name].filter((option) => option.value !== wildcard),
        multiple,
        ...(wildcard !== undefined ? { wildcard } : {}),
      },
    ];
  });
  const texts = searched.filter(
    (name) => (field(name).value.kind === 'text' && !(name in options)) || entity.fields[name]?.type === 'field-array'
  );
  const companions = new Set(all.flatMap((name) => field(name).companion ?? []));
  const editable = all.filter((name) => {
    const f = field(name);
    const rule = f.editRule.edit;
    return (
      f.write === 'user' &&
      'audience' in rule &&
      !rule.derived &&
      f.visibleAt !== 'hidden' &&
      !companions.has(name) &&
      entity.fields[name]?.type !== 'password'
    );
  });
  return { entity, descriptor, readable, listed, searched, listFilterable, sortable, defaultOrder, editable, choices, texts, prices, options };
}

/** A tuple Valibot's `picklist` takes, or null for none. */
function picklist(names: readonly string[]): v.PicklistSchema<[string, ...string[]], undefined> | null {
  const [first, ...rest] = names;
  return first === undefined ? null : v.picklist([first, ...rest]);
}

/**
 * The table's own schema of a `browse` call's filters and order: a filter only on a field the
 * table filters (`listFilterable`), the order on a sortable one. No filterable field: no filter.
 *
 * @param fields - The table's fields
 * @returns The schema of `{ where, orderBy }`
 */
export function browseQuerySchema(fields: EntityFields) {
  const field = picklist(fields.listFilterable);
  const filter = field
    ? v.object({ field, op: v.picklist(ENTITY_FILTER_OPERATORS), value: FilterValue })
    : v.never();
  return v.object({
    where: v.pipe(v.array(filter), v.maxLength(WHERE_MAX)),
    // why: `sortable` always holds `id`
    orderBy: v.optional(picklist(fields.sortable)!),
  });
}

/**
 * The table's own schema of an `update` call's `fields`: the editable fields, each its own
 * value schema (options, formats, bounds), optional, nullable when not required; any other field
 * refused. Null when no field is editable.
 *
 * @param fields - The table's fields
 * @returns The schema, or null
 */
export function updateFieldsSchema(fields: EntityFields) {
  if (fields.editable.length === 0) return null;
  const entries: v.ObjectEntries = {};
  for (const name of fields.editable) {
    const f = fields.descriptor.fields[name]!;
    // why: a presence-free value schema of any output (describeEntity); the CRUD rules validate again
    const value = f.value.schema as v.GenericSchema;
    entries[name] = v.optional(f.required === 'always' ? value : v.nullable(value));
  }
  return v.strictObject(entries);
}

/**
 * Why each filter's value does not fit its field's kind (a list for `in`, a scalar otherwise,
 * each of the field's type), as issues at `where.<i>.value`.
 *
 * @param fields - The entity's fields
 * @param where - The validated filters
 * @param message - The issue's text (rendered)
 * @returns The issues, empty when every value fits
 */
export function filterIssues(
  fields: EntityFields,
  where: readonly { field: string; op: string; value: unknown }[],
  message: string
): { path: string; message: string }[] {
  const issues: { path: string; message: string }[] = [];
  where.forEach((filter, i) => {
    const type = FILTER_VALUE_TYPE[fields.descriptor.fields[filter.field]!.value.kind];
    const values = filter.op === 'in' ? filter.value : [filter.value];
    const fits =
      Array.isArray(values) &&
      (filter.op === 'in') === Array.isArray(filter.value) &&
      values.every((value) => typeof value === type);
    if (!fits) issues.push({ path: `where.${i}.value`, message });
  });
  return issues;
}
