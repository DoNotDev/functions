// packages/functions/src/shared/ai/entities/capabilities.ts

/**
 * @fileoverview Entities as capabilities: four verbs taking the table as a parameter
 * (`entityCapabilities`)
 * @description Owner decisions D1, D2, D6 of `docs/plans/2026-12-14-capability-verbs.html`. At most
 * four capabilities, `browse`, `search`, `get` and `update`, each over the tables the app opts in
 * for it (`tables`: by collection; nothing else is exposed), the table a picklist argument:
 *   - `browse` {table, where?, orderBy?, direction?, limit?, startAfter?}: the table's rows as
 *     cards (kind = the collection), filtered on its list fields, sorted (the entity's
 *     `defaultSort` unless asked), page by page; text
 *     `capability.browse.found` / `capability.browse.empty`;
 *   - `search` {table, text} (text filled from the typed message, alone: no follow-up): reads the rows the
 *     table offers (its `where`, its `required` extensions), then ranks them (`rank.ts`), on the
 *     list fields, the card fields (`listCardFields`) and the prices the caller may read. No row: no Jev call. At most `AI_LIMITS.SEARCH_SCORED_MAX`: one,
 *     Jev's scores, which alone decide what fits. More: a first call reads the text's criteria
 *     over the choice fields, and the rows meeting the most of them are scored; with the
 *     table's `group`, the best group (the referenced row {id, name, slug}) as a card of kind
 *     `group`; text `capability.search.found` / `capability.search.empty` (with the table's
 *     `empty.actions` as buttons);
 *   - `get` {table, id}: one row as a card; `update` {table, id, fields}: changes some editable
 *     fields of one row (a write: an idempotency key, the table's approval), the row as a card.
 *     Both API and MCP only (`offeredOn: ['api', 'mcp']`).
 * A table's 1:1 extensions (`extend`, the `EntityExtensions` contract `EntityList` takes: e.g.
 * products → product_offers by `productId`, `where: { isDefault: true }`) are read once per
 * extension per call, through the port with the caller's rules (`field in ids` and its `where`),
 * and set on each row of `browse`, `search` and `get` as `row[key]`: the extension row's visible
 * fields (its link, `where`, status and audit fields left out), or null when it has none the
 * caller may see; `search`'s scoring reads them too. `update` never writes them. A `required` one
 * also decides the rows `browse` and `search` offer: those with an extension row the caller may
 * read (e.g. the price row of a product orderable now), read before them and before Jev is asked
 * anything, `AI_LIMITS.SEARCH_READ_MAX` at most; `get` reads any row by its id. Their rules are
 * core's (`entityExtensionProblems`, `isExtensionOwnedField`), the ones `EntityList` applies.
 * A table's `exclude: { field }` (a readable text field, e.g. an ingredient list): `search` drops
 * the rows whose field contains what the visitor names to avoid (`rank.ts`).
 * Each table is gated like a capability of its own (`"<verb>.<table>"`: its `when`, the editor's
 * switch, its approval, its use: `CapabilityTable`); `chat` lists the verbs the chat offers (router,
 * buttons; default `browse`, `search`), the others stay API and MCP only. `cards.shown` is the count the chat window shows (the table's `shown`, default
 * 3); API and MCP clients get every row. The published input schemas are generic (the table a
 * picklist); each call is validated again against its table's own schema (`fields.ts`). Every
 * read and write goes through the provider's entity port (`port.ts`), which applies the CRUD
 * functions' rules to the caller (role, owner, read rule, field masking, write check,
 * validation, audit fields). Failures are results: a missing or hidden row, a value the rules
 * refuse and a duplicate key are `isError` issues; a refused role or field is the 403 of a
 * refused capability (nothing about the rule is disclosed). Texts (`texts.ts`):
 * `capability.<verb>.<table>.title|description` from the entity's names, the app's override
 * winning; the reply lines of `browse` and `search` are the table's own
 * (`capability.<verb>.<table>.found|empty`, the app's or the editor's) when its texts hold one,
 * else the verb's (`capability.<verb>.found|empty`, the framework's or the app's).
 *
 * @version 0.2.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import {
  AI_ENTITY_VERBS,
  AI_LIMITS,
  AICardActionSchema,
  checkEntityExtensions,
  DoNotDevError,
  entityExtensionProblems,
  ERROR_CODES,
  formatFieldText,
  isExtensionOwnedField,
} from '@donotdev/core/server';
import type {
  AIEntityVerb,
  AIPlace,
  AnyEntity,
  CapabilityCaller,
  CapabilityAnnotations,
  CapabilityResult,
  CardAction,
  EntityExtensions,
  KeysetCursor,
  KeysetValue,
  When,
} from '@donotdev/core/server';

import { isEntity } from '../../crud/access.js';
import { READ_ONLY } from '../builtins/common.js';
import { defineCapability } from '../capabilities/define.js';
import type { Capability, CapabilityContext, CapabilityTable } from '../capabilities/define.js';
import { ROUTE_LIMITS } from '../capabilities/limits.js';
import { PageInputFields, PageOutputFields, readPage } from '../capabilities/paging.js';
import type { ApprovalMode } from '../capabilities/stores.js';
import { AI_TEXT_FALLBACK } from '../capabilities/translate.js';
import type { MessagesByLanguage } from '../capabilities/translate.js';
import {
  browseQuerySchema,
  entityFields,
  FilterValue,
  filterIssues,
  IdSchema,
  updateFieldsSchema,
  WHERE_MAX,
} from './fields.js';
import type { EntityFields } from './fields.js';
import { ENTITY_FILTER_OPERATORS } from './port.js';
import type { EntityFilter, EntityPort, EntityRow, EntitySearch } from './port.js';
import {
  buildCriteriaRequest,
  buildScoreRequest,
  criteriaFilters,
  rankRows,
  SEARCH_SCORE_KEY,
  SEARCH,
  searchGroup,
  rowsToScore,
} from './rank.js';
import type { LabelledChoice, SearchExclusion, SearchSubject } from './rank.js';
import { entityMessages, fallbackLabel } from './texts.js';
import type { EntityLocales } from './texts.js';

/** Hints of an entity update: it overwrites values (destructive), the same update twice is one. */
const ENTITY_UPDATE: CapabilityAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
};

/** Cards the chat window shows by default (`cards.shown`). */
export const ENTITY_SHOWN_DEFAULT = 3;

/** Text segments under `capability.<verb>.` a table name would collide with. */
const RESERVED_TABLES = new Set(['title', 'description', 'input', 'output', 'found', 'empty', 'done']);

/** A table name: a collection name, as it sits in a text key and a unit name. */
const TABLE_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/** Longest field name a call may send. */
const FIELD_MAX = 64;

/** One opted-in table (by collection). */
export interface EntityTableOptions<P> {
  /** The verbs on this table (`update` needs an editable field). */
  verbs: readonly AIEntityVerb[];
  /** Who may use the verbs on this table, over the caller's facts; required. */
  when: When;
  /**
   * The rows this table ever offers: filters every `browse` and `search` applies, before Jev is
   * asked anything, on its list fields or `status`. A rule on another entity's rows (e.g. the
   * products orderable now) is a `required` extension (`extend`). Never the caller's rights: those
   * are the entity's rules.
   */
  where?: readonly EntityFilter[];
  /**
   * Cards the chat window shows, the best first (`cards.shown`), 1 to `AI_LIMITS.CARDS_MAX`: a
   * number, or the app's setting read at each call. Default {@link ENTITY_SHOWN_DEFAULT}.
   */
  shown?: number | ((caller: CapabilityCaller, platform: P) => Promise<number>);
  /** A reference field of the list fields `search` groups by: the best group's row is its card. */
  group?: string;
  /**
   * The verbs the chat offers on this table (router candidates, buttons); the others stay API and
   * MCP only. Default {@link ENTITY_CHAT_DEFAULT} (`browse`, `search`); `[]`: API and MCP only.
   * `get` and `update` are never in the chat.
   */
  chat?: readonly ('browse' | 'search')[];
  /**
   * The buttons `search` shows with its empty line (`capability.search.<table>.empty`, else
   * `capability.search.empty`) when it finds nothing, by
   * capability name (filtered like any result's actions: `allowedActions`).
   */
  empty?: { actions: readonly string[] };
  /**
   * The buttons of every card of this table, in every verb's answer (`cards.actions`, filtered
   * like any result's actions: `allowedActions`): each a capability whose `fields` take
   * arguments from the card's row (`id` or a list field), e.g. an order's
   * `{ name: 'problem', fields: { purchase: 'id' } }`. The app's card renderer draws them.
   */
  card?: { actions: readonly CardAction[] };
  /**
   * `search` drops the rows whose `field` (a readable text field, e.g. an ingredient list)
   * contains what the visitor names to avoid (an allergy): Jev reads it (`rank.ts`); a row whose
   * field is unknown to the caller is dropped when the visitor names one.
   */
  exclude?: { field: string };
  /**
   * The table's 1:1 extensions (the `EntityList` contract): each row of `browse`, `search` and
   * `get` carries `row[key]`, its extension row as the caller sees it, or null. A key is no
   * field of any opted-in table; `field` references this table's collection. `required`: `browse`
   * and `search` offer only the rows that have one.
   */
  extend?: EntityExtensions;
}

/** What `entityCapabilities` needs from the app. */
export interface EntityCapabilitiesOptions<P> {
  /** The provider's entity port (Supabase: `supabaseEntityPort()`). */
  port: EntityPort<P>;
  /** The opted-in tables by collection; nothing else is exposed. */
  tables: Readonly<Record<string, EntityTableOptions<P>>>;
  /**
   * Manual approval of an update, per table with `update`: `ttlMs` the request's expiry,
   * `default: 'manual'` to make a person approve each change (the editor may switch it).
   */
  approval?: Readonly<Record<string, { ttlMs: number; default?: ApprovalMode }>>;
  /**
   * The entity locale trees per language (language → namespace → the app's locale JSON): the
   * entities' names, field and option labels. The fallback language (`en`) holds every opted-in
   * entity's namespace, its `name` and `namePlural`.
   */
  locales: EntityLocales;
}

/** The capabilities, and their texts to merge into the app's `messages` (per language). */
export interface EntityCapabilities<P> {
  capabilities: Capability<P>[];
  messages: MessagesByLanguage;
}

/** A table as the verbs run it. */
interface Table<P> {
  name: string;
  options: EntityTableOptions<P>;
  fields: EntityFields;
  where: readonly EntityFilter[];
  shownOf: (ctx: CapabilityContext<P>) => Promise<number>;
  /** `search`: the choice fields, labelled; the subject; a row's readable text. */
  choices: readonly LabelledChoice[];
  subject: SearchSubject;
  textOf: (row: EntityRow) => string;
  /** `search`'s group: the reference field and the referenced entity. */
  group: { field: string; entity: AnyEntity } | null;
  extensions: readonly Extension[];
  /** `search`'s exclusion field and its label, or null. */
  exclude: { field: string; label: string } | null;
}

/** A table's extension as the verbs read it. */
interface Extension {
  key: string;
  entity: AnyEntity;
  /** Its reference field to the table's rows. */
  field: string;
  /** Its `where`, as filters. */
  where: readonly EntityFilter[];
  /** Whether `browse` and `search` offer only the rows that have one. */
  required: boolean;
  /** Whether a field shows through it (not the link, `where`, status nor audit fields: `isExtensionOwnedField`). */
  shown: (field: string) => boolean;
  /** A field's label for `search`'s scoring. */
  labelOf: (field: string) => string;
}

/** Extension rows by the id of the row they extend: the fields that show. */
type ExtensionRows = ReadonlyMap<unknown, Record<string, unknown>>;

/**
 * An extension's rows as the caller sees them, in one port read: those of the rows `ids`, or every
 * one (`null`, at most `AI_LIMITS.SEARCH_READ_MAX`). None when the caller may not read it (role,
 * its link field): never the call's failure.
 */
async function readExtension<P>(
  ext: Extension,
  ids: readonly string[] | null,
  o: EntityCapabilitiesOptions<P>,
  ctx: CapabilityContext<P>
): Promise<ExtensionRows> {
  const byRow = new Map<unknown, Record<string, unknown>>();
  let read: EntityRow[];
  try {
    read = await o.port.search(
      ext.entity,
      {
        where: [...(ids ? [{ field: ext.field, op: 'in' as const, value: ids }] : []), ...ext.where],
        orderBy: { field: 'id', direction: 'asc' },
        page: { limit: ids ? ids.length : AI_LIMITS.SEARCH_READ_MAX, after: null },
        fields: Object.keys(ext.entity.fields),
      },
      ctx
    );
  } catch (error) {
    if (error instanceof DoNotDevError && error.code === ERROR_CODES.PERMISSION_DENIED) return byRow;
    throw error;
  }
  for (const row of read)
    if (!byRow.has(row[ext.field]))
      byRow.set(row[ext.field], Object.fromEntries(Object.entries(row).filter(([name]) => ext.shown(name))));
  return byRow;
}

/** The keyset cursor of a row read in the order of `field`. */
const cursorOf = (row: EntityRow, field: string): KeysetCursor => ({
  id: row.id,
  // why: the sort field is the id or a listed scalar field (`sortable`, `defaultOrder`), so its value is a keyset value
  orderBy: { [field]: (row[field] ?? null) as KeysetValue },
});

/**
 * The rows `browse` and `search` offer: those under the table's `where` that have a row of each
 * `required` extension; `extensions`: those rows, by key, so `extendRows` never reads them again.
 * `read` takes the table's rows in order, `AI_LIMITS.SEARCH_READ_MAX` at a time, and keeps the
 * offered ones until the page is full.
 */
async function offeredRows<P>(
  t: Table<P>,
  o: EntityCapabilitiesOptions<P>,
  ctx: CapabilityContext<P>
): Promise<{ read: (input: EntitySearch) => Promise<EntityRow[]>; extensions: ReadonlyMap<string, ExtensionRows> }> {
  const extensions = new Map(
    await Promise.all(
      t.extensions
        .filter((ext) => ext.required)
        .map(async (ext) => [ext.key, await readExtension(ext, null, o, ctx)] as const)
    )
  );
  const required = [...extensions.values()];
  const read = async (input: EntitySearch): Promise<EntityRow[]> => {
    const search = { ...input, where: [...t.where, ...input.where] };
    if (required.length === 0) return o.port.search(t.fields.entity, search, ctx);
    const kept: EntityRow[] = [];
    if (required.some((rows) => rows.size === 0)) return kept;
    const limit = AI_LIMITS.SEARCH_READ_MAX;
    let after = input.page.after;
    // why: not an `in` filter of the offered ids: a request of a few hundred ids is too long for the data API
    for (;;) {
      const rows = await o.port.search(t.fields.entity, { ...search, page: { limit, after } }, ctx);
      kept.push(...rows.filter((row) => required.every((found) => found.has(row.id))));
      if (kept.length >= input.page.limit || rows.length < limit) return kept.slice(0, input.page.limit);
      after = cursorOf(rows.at(-1)!, input.orderBy.field);
    }
  };
  return { read, extensions };
}

/** Sets `row[key]` for each extension of the table: one port read each, but those `read` already. */
async function extendRows<P>(
  t: Table<P>,
  rows: readonly EntityRow[],
  o: EntityCapabilitiesOptions<P>,
  ctx: CapabilityContext<P>,
  read?: ReadonlyMap<string, ExtensionRows>
): Promise<EntityRow[]> {
  if (t.extensions.length === 0 || rows.length === 0) return [...rows];
  const ids = rows.map((row) => row.id);
  const found = await Promise.all(t.extensions.map((ext) => read?.get(ext.key) ?? readExtension(ext, ids, o, ctx)));
  return rows.map((row) => ({
    ...row,
    ...Object.fromEntries(t.extensions.map((ext, i) => [ext.key, found[i]!.get(row.id) ?? null])),
  }));
}

/** A `shown` count: 1 to `AI_LIMITS.CARDS_MAX`. */
const ShownSchema = v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(AI_LIMITS.CARDS_MAX));

/**
 * The cards of rows: the kind (the collection), every row as the caller sees it (with its
 * tables' extensions: an object or null), `shown`.
 */
function cardsSchema<P>(tables: readonly Table<P>[]) {
  const keys = new Set(tables.flatMap((t) => t.extensions.map((ext) => ext.key)));
  // why: the keys are the app's, known at definition only: a row is typed as the port's (`EntityRow`)
  const extensions: v.ObjectEntries = Object.fromEntries(
    [...keys].map((key) => [key, v.optional(v.nullable(v.record(v.string(), v.unknown())))])
  );
  return v.object({
    kind: v.string(),
    items: v.array(v.looseObject(extensions)),
    shown: ShownSchema,
    actions: v.optional(v.pipe(v.array(AICardActionSchema), v.readonly())),
  });
}

/** The cards of a table's rows: its kind, the rows, `shown`, the table's card buttons. */
function cardsOf<P>(t: Table<P>, items: EntityRow[], shown: number) {
  return { kind: t.name, items, shown, ...(t.options.card ? { actions: t.options.card.actions } : {}) };
}

/** `search`'s output: the found line, the rows as cards, the best group's card. */
function searchOutputSchema<P>(tables: readonly Table<P>[]) {
  return v.object({
    /** `found` over the rows, `empty` with none: the table's line, else the verb's (`replyLine`). */
    text: v.string(),
    /** Every eligible row, best first, with Jev's score (`SEARCH_SCORE_KEY`); `shown`: how many the chat window shows. */
    cards: cardsSchema(tables),
    group: v.nullable(v.object({ id: v.string(), label: v.string(), card: v.record(v.string(), v.unknown()) })),
  });
}

/** What `search` answers: its output schema's type. */
type SearchContent = v.InferOutput<ReturnType<typeof searchOutputSchema>>;

/** A field name a call sends (checked against the table's own schema in the handler). */
const FieldName = v.pipe(v.string(), v.minLength(1), v.maxLength(FIELD_MAX));

function checkShown(shown: number): number {
  if (!v.is(ShownSchema, shown))
    throw new Error(`entityCapabilities: shown must be 1 to ${AI_LIMITS.CARDS_MAX}, got ${shown}`);
  return shown;
}

function isError(issues: readonly { path?: string; message: string }[]): CapabilityResult<never> {
  return { resultType: 'complete', isError: true, issues };
}

/** A Valibot issue at the call's path (`prefix` before the table schema's own path). */
function issueOf(issue: v.BaseIssue<unknown>, prefix: string): { path?: string; message: string } {
  const keys = [...(prefix ? [prefix] : []), ...(issue.path ?? []).map((item) => String(item.key))];
  return { ...(keys.length > 0 ? { path: keys.join('.') } : {}), message: issue.message };
}

/** The validation issues a CRUD rule attached (`details.validationErrors`: Valibot issues). */
function validationIssues(error: DoNotDevError): { path?: string; message: string }[] {
  const list: unknown = error.details?.validationErrors;
  if (!Array.isArray(list)) return [];
  return list.flatMap((issue: unknown) => {
    if (typeof issue !== 'object' || issue === null || !('message' in issue) || typeof issue.message !== 'string')
      return [];
    const keys = 'path' in issue && Array.isArray(issue.path)
      ? issue.path.map((item: unknown) => String((item as { key?: unknown }).key))
      : [];
    return [{ ...(keys.length > 0 ? { path: keys.join('.') } : {}), message: issue.message }];
  });
}

/**
 * Runs the port calls of a verb and turns the CRUD errors into the capability's answer: a missing
 * or hidden row, a refused value and a duplicate key are issues; a refused role or field is a
 * plain 403 (`Not allowed`, never the rule); anything else fails the call.
 */
async function settle<T, P>(
  ctx: CapabilityContext<P>,
  run: () => Promise<CapabilityResult<T>>
): Promise<CapabilityResult<T>> {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof DoNotDevError)) throw error;
    switch (error.code) {
      case ERROR_CODES.PERMISSION_DENIED:
        throw new DoNotDevError('Not allowed', ERROR_CODES.PERMISSION_DENIED);
      case ERROR_CODES.NOT_FOUND:
        return isError([{ message: ctx.t('capability.entity.notFound') }]);
      case ERROR_CODES.ALREADY_EXISTS: {
        const fields: unknown = error.details?.fields;
        const message = ctx.t('capability.entity.duplicate');
        return isError(
          Array.isArray(fields) && fields.length > 0
            ? fields.map((path) => ({ path: `fields.${String(path)}`, message }))
            : [{ message }]
        );
      }
      case ERROR_CODES.INVALID_ARGUMENT: {
        const issues = validationIssues(error).map((issue) => ({
          ...issue,
          ...(issue.path !== undefined ? { path: `fields.${issue.path}` } : {}),
        }));
        return isError(issues.length > 0 ? issues : [{ message: ctx.t('capability.entity.invalid') }]);
      }
      default:
        throw error;
    }
  }
}

const complete = <T>(structuredContent: T): CapabilityResult<T> => ({ resultType: 'complete', structuredContent });

/** The table picklist of a verb's input. */
function tableField(names: readonly string[]) {
  const [first, ...rest] = names;
  // why: a verb is built only over at least one table
  return v.picklist([first!, ...rest]);
}

/** The verbs the chat offers on a table without `chat`. */
export const ENTITY_CHAT_DEFAULT = ['browse', 'search'] as const;

/** Where `get` and `update` are offered, and `browse` / `search` on a table whose `chat` leaves them out. */
const OUT_OF_CHAT = ['api', 'mcp'] as const satisfies readonly AIPlace[];

/** The gates of a verb's tables (`CapabilityDefinition.tables`): the chat offers the verb where the table lists it. */
function gatesOf<P>(
  tables: readonly Table<P>[],
  verb: AIEntityVerb,
  approval?: EntityCapabilitiesOptions<P>['approval']
): Record<string, CapabilityTable> {
  return Object.fromEntries(
    tables.map((t) => [
      t.name,
      {
        when: t.options.when,
        ...((t.options.chat ?? ENTITY_CHAT_DEFAULT).some((offered) => offered === verb) ? {} : { offeredOn: OUT_OF_CHAT }),
        ...(t.options.card ? { actions: t.options.card.actions } : {}),
        ...(approval?.[t.name] ? { approval: approval[t.name] } : {}),
      },
    ])
  );
}

/**
 * A verb's reply line on a table: the table's own (`capability.<verb>.<table>.found|empty`) when
 * the app's or the editor's texts hold it, else the verb's (`capability.<verb>.found|empty`). One
 * lookup through the request's text layers (`ctx.find`, `ctx.t`).
 *
 * @param ctx - The call's context
 * @param verb - The verb answering
 * @param table - The table it read
 * @param line - `found` over rows, `empty` with none
 * @returns The line
 */
function replyLine<P>(
  ctx: CapabilityContext<P>,
  verb: 'browse' | 'search',
  table: string,
  line: 'found' | 'empty'
): string {
  return ctx.find(`capability.${verb}.${table}.${line}`) ?? ctx.t(`capability.${verb}.${line}`);
}

function browseCapability<P>(tables: readonly Table<P>[], o: EntityCapabilitiesOptions<P>): Capability<P> {
  const byName = new Map(tables.map((t) => [t.name, t]));
  const querySchemas = new Map(tables.map((t) => [t.name, browseQuerySchema(t.fields)]));
  return defineCapability({
    name: 'browse',
    framework: true,
    tables: gatesOf(tables, 'browse'),
    inputSchema: v.object({
      table: tableField(tables.map((t) => t.name)),
      where: v.optional(
        v.pipe(
          v.array(v.object({ field: FieldName, op: v.picklist(ENTITY_FILTER_OPERATORS), value: FilterValue })),
          v.maxLength(WHERE_MAX)
        ),
        []
      ),
      orderBy: v.optional(FieldName),
      direction: v.optional(v.picklist(['asc', 'desc'])),
      ...PageInputFields,
    }),
    outputSchema: v.object({ text: v.string(), cards: cardsSchema(tables), ...PageOutputFields }),
    annotations: READ_ONLY,
    handler: async (input, ctx) => {
      const t = byName.get(input.table)!;
      const query = v.safeParse(querySchemas.get(t.name)!, { where: input.where, orderBy: input.orderBy });
      if (!query.success) return isError(query.issues.map((issue) => issueOf(issue, '')));
      const { where } = query.output;
      const issues = filterIssues(t.fields, where, ctx.t('capability.entity.invalid'));
      if (issues.length > 0) return isError(issues);
      const asked = query.output.orderBy;
      const order = asked ? { field: asked, direction: 'asc' as const } : t.fields.defaultOrder;
      const orderBy = { field: order.field, direction: input.direction ?? order.direction };
      return settle(ctx, async () => {
        const offered = await offeredRows(t, o, ctx);
        const [page, shown] = await Promise.all([
          readPage<EntityRow>(
            input,
            (request) => offered.read({ where, orderBy, page: request }),
            (row) => cursorOf(row, orderBy.field)
          ),
          t.shownOf(ctx),
        ]);
        return complete({
          text: replyLine(ctx, 'browse', t.name, page.rows.length > 0 ? 'found' : 'empty'),
          cards: cardsOf(t, await extendRows(t, page.rows, o, ctx, offered.extensions), shown),
          hasMore: page.hasMore,
          lastVisible: page.lastVisible,
        });
      });
    },
  });
}

/**
 * The exclusion field's value of each scored row, in order (null: unknown to the caller): from
 * the row when `search` reads the field, else one read of it.
 */
async function exclusionOf<P>(
  t: Table<P>,
  rows: readonly EntityRow[],
  o: EntityCapabilitiesOptions<P>,
  ctx: CapabilityContext<P>
): Promise<SearchExclusion | undefined> {
  if (!t.exclude) return undefined;
  const { field, label } = t.exclude;
  const text = (value: unknown) => (typeof value === 'string' && value.trim() !== '' ? value : null);
  if (t.fields.searched.includes(field)) return { label, values: rows.map((row) => text(row[field])) };
  const ids = rows.map((row) => row.id);
  const read = await o.port.search(
    t.fields.entity,
    {
      where: [{ field: 'id', op: 'in', value: ids }],
      orderBy: { field: 'id', direction: 'asc' },
      page: { limit: ids.length, after: null },
      fields: [field],
    },
    ctx
  );
  const byId = new Map(read.map((row) => [row.id, text(row[field])]));
  return { label, values: ids.map((id) => byId.get(id) ?? null) };
}

/** The card of a search's best group: the referenced row's id, name and slug. */
async function groupCard<P>(
  t: Table<P>,
  id: string,
  o: EntityCapabilitiesOptions<P>,
  ctx: CapabilityContext<P>
): Promise<{ id: string; label: string; card: Record<string, unknown> } | null> {
  // why: called only for a table with a group
  const { entity } = t.group!;
  let row: EntityRow;
  try {
    row = await o.port.get(entity, { id }, ctx);
  } catch (error) {
    // a group the caller may not see is no group, never the search's failure
    if (error instanceof DoNotDevError && error.code === ERROR_CODES.NOT_FOUND) return null;
    throw error;
  }
  if (typeof row.name !== 'string')
    throw new Error(`search ${t.name}: the ${entity.collection} row ${id} has no name to show`);
  return {
    id: row.id,
    label: row.name,
    card: { id: row.id, name: row.name, ...(typeof row.slug === 'string' ? { slug: row.slug } : {}) },
  };
}

function searchCapability<P>(tables: readonly Table<P>[], o: EntityCapabilitiesOptions<P>): Capability<P> {
  const byName = new Map(tables.map((t) => [t.name, t]));
  return defineCapability({
    name: 'search',
    framework: true,
    tables: gatesOf(tables, 'search'),
    inputSchema: v.object({
      table: tableField(tables.map((t) => t.name)),
      text: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(AI_LIMITS.TEXT_MAX)),
    }),
    outputSchema: searchOutputSchema(tables),
    annotations: READ_ONLY,
    fill: { text: 'message' },
    rateLimits: ROUTE_LIMITS,
    handler: async (input, ctx) => {
      const t = byName.get(input.table)!;
      const apiKey = ctx.jev.apiKey();
      return settle(ctx, async (): Promise<CapabilityResult<SearchContent>> => {
        const [offered, shown] = await Promise.all([offeredRows(t, o, ctx), t.shownOf(ctx)]);
        const nothing: CapabilityResult<SearchContent> = {
          resultType: 'complete',
          structuredContent: {
            text: replyLine(ctx, 'search', t.name, 'empty'),
            cards: cardsOf(t, [], shown),
            group: null,
          },
          actions: (t.options.empty?.actions ?? []).map((name) => ({ name })),
        };
        // 1. the rows the table offers, of at most SEARCH_READ_MAX read; none: Jev is not asked
        const readRows = (where: readonly EntityFilter[]) =>
          offered.read({
            where,
            orderBy: { field: 'id', direction: 'asc' },
            page: { limit: AI_LIMITS.SEARCH_READ_MAX, after: null },
            fields: t.fields.searched,
          });
        let read = await readRows([]);
        if (read.length === 0) return nothing;
        // 2. more than Jev scores: the criteria the text asks for, over the choice fields, pick them
        let filters: EntityFilter[] = [];
        if (read.length > AI_LIMITS.SEARCH_SCORED_MAX) {
          const criteria = buildCriteriaRequest(ctx.jev.model, t.subject, t.choices, input.text);
          if (criteria) filters = criteriaFilters(t.choices, (await ctx.jev.call(criteria, { apiKey })).response);
          // a table longer than one read: first its rows under the single choices every row fills
          const filled = filters.filter((f) => f.op === 'in' && t.fields.descriptor.fields[f.field]!.required === 'always');
          if (filled.length > 0 && read.length === AI_LIMITS.SEARCH_READ_MAX) {
            const met = await readRows(filled);
            const ids = new Set(met.map((row) => row.id));
            read = [...met, ...read.filter((row) => !ids.has(row.id))];
          }
        }
        // 3. the best SEARCH_SCORED_MAX, 4. Jev's scores: they alone decide what fits
        // the extensions of the rows scored only: one read each, Jev reads them with the row
        const best = rowsToScore(read, t.textOf, input.text, filters, AI_LIMITS.SEARCH_SCORED_MAX);
        const rows = await extendRows(t, best, o, ctx, offered.extensions);
        const request = buildScoreRequest(
          ctx.jev.model,
          t.subject,
          rows.map(t.textOf),
          input.text,
          await exclusionOf(t, rows, o, ctx)
        );
        const { response } = await ctx.jev.call(request, {
          apiKey,
          longContext: JSON.stringify(request).length > SEARCH.LONG_CONTEXT_CHARS,
        });
        const ranked = rankRows(rows, request, response);
        if (ranked.length === 0) return nothing;
        const field = t.group?.field;
        const groupId =
          field === undefined
            ? null
            : searchGroup(ranked, (row) => (typeof row[field] === 'string' ? row[field] : null), shown);
        return complete<SearchContent>({
          text: replyLine(ctx, 'search', t.name, 'found'),
          cards: cardsOf(t, ranked.map(({ row, score }) => ({ ...row, [SEARCH_SCORE_KEY]: score })), shown),
          group: groupId === null ? null : await groupCard(t, groupId, o, ctx),
        });
      });
    },
  });
}

function getCapability<P>(tables: readonly Table<P>[], o: EntityCapabilitiesOptions<P>): Capability<P> {
  const byName = new Map(tables.map((t) => [t.name, t]));
  return defineCapability({
    name: 'get',
    framework: true,
    offeredOn: OUT_OF_CHAT,
    tables: gatesOf(tables, 'get'),
    inputSchema: v.object({ table: tableField(tables.map((t) => t.name)), id: IdSchema }),
    outputSchema: v.object({ cards: cardsSchema(tables) }),
    annotations: READ_ONLY,
    handler: (input, ctx) => {
      const t = byName.get(input.table)!;
      return settle(ctx, async () =>
        complete({
          cards: cardsOf(t, await extendRows(t, [await o.port.get(t.fields.entity, { id: input.id }, ctx)], o, ctx), 1),
        })
      );
    },
  });
}

function updateCapability<P>(tables: readonly Table<P>[], o: EntityCapabilitiesOptions<P>): Capability<P> {
  const byName = new Map(tables.map((t) => [t.name, t]));
  // why: entityCapabilities refuses an update table with no editable field
  const fieldSchemas = new Map(tables.map((t) => [t.name, updateFieldsSchema(t.fields)!]));
  return defineCapability({
    name: 'update',
    framework: true,
    offeredOn: OUT_OF_CHAT,
    tables: gatesOf(tables, 'update', o.approval),
    inputSchema: v.object({
      table: tableField(tables.map((t) => t.name)),
      id: IdSchema,
      fields: v.record(FieldName, v.unknown()),
    }),
    outputSchema: v.object({ cards: cardsSchema(tables) }),
    annotations: ENTITY_UPDATE,
    handler: async (input, ctx) => {
      const t = byName.get(input.table)!;
      const parsed = v.safeParse(fieldSchemas.get(t.name)!, input.fields);
      if (!parsed.success) return isError(parsed.issues.map((issue) => issueOf(issue, 'fields')));
      const values = Object.fromEntries(Object.entries(parsed.output).filter(([, value]) => value !== undefined));
      if (Object.keys(values).length === 0)
        return isError([{ path: 'fields', message: ctx.t('capability.entity.nothingToUpdate') }]);
      return settle(ctx, async () =>
        complete({
          cards: cardsOf(t, [await o.port.update(t.fields.entity, { id: input.id, values }, ctx)], 1),
        })
      );
    },
  });
}

/** A value as Jev reads it (options by their label), or null for none. */
function shownValue(value: unknown, options?: ReadonlyMap<string, string>): string | null {
  const show = (item: unknown) => (typeof item === 'string' ? (options?.get(item) ?? item) : String(item));
  if (value === null || value === undefined || value === '' || (typeof value === 'object' && !Array.isArray(value)))
    return null;
  const text = Array.isArray(value) ? value.map(show).join(', ') : show(value);
  return text || null;
}

/**
 * A row's readable text: each text, list of texts, price and choice field with a value, labelled, then each
 * extension's fields but its references (once read: `extendRows`), labelled.
 */
function rowTextOf(
  fields: EntityFields,
  choices: readonly LabelledChoice[],
  labelOf: (name: string) => string,
  extensions: readonly Extension[]
) {
  const optionLabels = new Map(choices.map((c) => [c.name, new Map(c.options.map((op) => [op.value, op.label]))]));
  const names = [...fields.texts, ...fields.prices, ...choices.map((c) => c.name)];
  const formatted = new Set(fields.prices);
  const textOf = (name: string, value: unknown): string | null => {
    const field = fields.entity.fields[name];
    return field && (field.type === 'field-array' || formatted.has(name))
      ? formatFieldText(value, field, (key) => key)
      : shownValue(value, optionLabels.get(name));
  };
  return (row: EntityRow): string =>
    [
      ...names.flatMap((name) => {
        const text = textOf(name, row[name]);
        return text === null ? [] : [`${labelOf(name)}: ${text}`];
      }),
      ...extensions.flatMap((ext) => {
        const extension = row[ext.key];
        if (typeof extension !== 'object' || extension === null) return [];
        return Object.entries(extension).flatMap(([name, value]) => {
          // a reference is an id: nothing to read in it
          const text = ext.entity.fields[name]?.type === 'reference' ? null : shownValue(value);
          return text === null ? [] : [`${ext.labelOf(name)}: ${text}`];
        });
      }),
    ].join('\n');
}

/**
 * A table's extensions, checked by the contract's rules (`entityExtensionProblems` of
 * `@donotdev/core`, shared with `EntityList`), and one rule of the verbs: a key is no field of
 * another opted-in table either (their rows share the cards' schema) nor `id`.
 */
function extensionsOf(
  name: string,
  entity: AnyEntity,
  extend: EntityExtensions | undefined,
  tableFields: ReadonlySet<string>,
  locales: EntityLocales,
  problems: string[]
): Extension[] {
  const at = `tables.${name}`;
  const found = entityExtensionProblems(entity, extend);
  for (const key of Object.keys(extend ?? {}))
    if (key === 'id' || (tableFields.has(key) && !(key in entity.fields)))
      found.push(`extend: key "${key}" must not be a field of an opted-in table.`);
  if (found.length > 0) {
    problems.push(...found.map((problem) => `${at}.${problem}`));
    return [];
  }
  return checkEntityExtensions(entity, extend).map((ext) => ({
    key: ext.key,
    entity: ext.entity,
    field: ext.field,
    where: Object.entries(ext.where).map(([field, value]) => ({ field, op: '==' as const, value })),
    required: ext.required,
    shown: (field: string) => !isExtensionOwnedField(ext, field),
    labelOf: (field: string) =>
      fallbackLabel(ext.entity, ext.entity.fields[field]?.label ?? field, locales, AI_TEXT_FALLBACK),
  }));
}

/**
 * The entity verbs over the opted-in tables (see the file header), and their texts. Throws ONE
 * error listing every problem: a table no entity has, a bad table name, no or an unknown verb,
 * `update` on a table with no editable field, `approval` on a table without `update`, a `shown`
 * out of bounds, a `where` or `group` naming a field the table does not list (`group`: a
 * reference to an entity of `entities`), a bad `extend` (the contract's rules,
 * `entityExtensionProblems`; a key naming a field of another opted-in table or `id`), a bad
 * `exclude` (no readable text field, or a table without `search`), a missing entity text (namespace, `name`, `namePlural` in the
 * fallback language).
 *
 * @param entities - The app's entities (`import * as entities`: non-entity exports are skipped)
 * @param o - The port, the opted-in tables, approvals, locales
 * @returns The capabilities (list them in `defineAI`) and their texts (merge them into its
 *   `messages`, the app's own after them)
 * @throws {Error} Every problem found
 *
 * @example
 * ```typescript
 * import { entityCapabilities, supabaseEntityPort } from '@donotdev/functions/supabase';
 * import * as entities from './entities.ts';
 * import productsEn from '../../../src/locales/entity-product_en.json' with { type: 'json' };
 *
 * const entityAI = entityCapabilities(entities, {
 *   port: supabaseEntityPort(),
 *   tables: {
 *     products: {
 *       verbs: ['browse', 'search'],
 *       when: IS_PRO,
 *       group: 'brandId',
 *       extend: { offer: { entity: productOfferEntity, field: 'productId', where: { isDefault: true } } },
 *       empty: { actions: ['openCatalogue'] },
 *     },
 *     orders: { verbs: ['browse', 'get'], when: SIGNED_IN },
 *     pro_accounts: { verbs: ['browse', 'update'], when: SIGNED_IN, chat: [] },
 *   },
 *   approval: { pro_accounts: { ttlMs: 86_400_000, default: 'manual' } },
 *   locales: { en: { 'entity-product': productsEn, 'entity-order': ordersEn } },
 * });
 * defineAI({ ..., capabilities: [...mine, ...entityAI.capabilities],
 *   messages: { en: { ...entityAI.messages.en, ...myEn } } });
 * ```
 */
export function entityCapabilities<P>(
  entities: Readonly<Record<string, unknown>>,
  o: EntityCapabilitiesOptions<P>
): EntityCapabilities<P> {
  const problems: string[] = [];
  const byCollection = new Map<string, AnyEntity>();
  for (const value of Object.values(entities))
    // why: isEntity checks the shape defineEntity gives; AnyEntity is its widest type
    if (isEntity(value)) byCollection.set(value.collection, value as unknown as AnyEntity);

  const byVerb = new Map<AIEntityVerb, Table<P>[]>(AI_ENTITY_VERBS.map((verb) => [verb, []]));
  // an extension key never shadows a field of a table its verbs share the cards of
  const tableFields = new Set(
    Object.keys(o.tables).flatMap((name) => Object.keys(byCollection.get(name)?.fields ?? {}))
  );
  for (const [name, options] of Object.entries(o.tables)) {
    const at = `tables.${name}`;
    const entity = byCollection.get(name);
    if (!TABLE_PATTERN.test(name) || RESERVED_TABLES.has(name)) problems.push(`${at}: not a usable table name`);
    if (!entity) {
      problems.push(`${at}: no entity has this collection`);
      continue;
    }
    if (options.verbs.length === 0) problems.push(`${at}: no verb`);
    if (new Set(options.verbs).size !== options.verbs.length) problems.push(`${at}: a verb is listed twice`);
    for (const verb of options.verbs)
      if (!AI_ENTITY_VERBS.includes(verb)) problems.push(`${at}: "${verb}" is no verb (${AI_ENTITY_VERBS.join(', ')})`);
    const fields = entityFields(entity);
    if (options.verbs.includes('update') && fields.editable.length === 0)
      problems.push(`${at}: update, but no field an update may send`);
    if (
      options.verbs.includes('search') &&
      (Object.hasOwn(entity.fields, SEARCH_SCORE_KEY) || Object.hasOwn(options.extend ?? {}, SEARCH_SCORE_KEY))
    )
      problems.push(`${at}: "${SEARCH_SCORE_KEY}" is the key of search's score, not a field or an extension`);
    const { shown = ENTITY_SHOWN_DEFAULT } = options;
    if (typeof shown === 'number' && !v.is(ShownSchema, shown))
      problems.push(`${at}: shown must be 1 to ${AI_LIMITS.CARDS_MAX}`);
    const { where = [] } = options;
    for (const { field } of where)
      if (!fields.listed.includes(field) && field !== 'status')
        problems.push(`${at}: where names "${field}", not a list field nor status`);
    let group: Table<P>['group'] = null;
    if (options.group !== undefined) {
      const reference = (entity.fields[options.group]?.validation as { reference?: unknown } | undefined)?.reference;
      const target = typeof reference === 'string' ? byCollection.get(reference) : undefined;
      if (!fields.listed.includes(options.group) || !target)
        problems.push(`${at}: group "${options.group}" is not a list field referencing an entity`);
      else group = { field: options.group, entity: target };
    }
    for (const action of options.card?.actions ?? [])
      for (const [argument, field] of Object.entries(action.fields))
        if (field !== 'id' && !fields.listed.includes(field))
          problems.push(`${at}: card action "${action.name}" takes "${argument}" from "${field}", not id nor a list field`);
    const labelOf = (field: string) => fallbackLabel(entity, entity.fields[field]?.label ?? field, o.locales, AI_TEXT_FALLBACK);
    const choices: LabelledChoice[] = fields.choices.map((choice) => ({
      ...choice,
      label: labelOf(choice.name),
      options: choice.options.map((option) => ({
        value: option.value,
        label: fallbackLabel(entity, option.label, o.locales, AI_TEXT_FALLBACK),
      })),
    }));
    const extensions = extensionsOf(name, entity, options.extend, tableFields, o.locales, problems);
    let exclude: Table<P>['exclude'] = null;
    if (options.exclude !== undefined) {
      const { field } = options.exclude;
      if (!options.verbs.includes('search')) problems.push(`${at}: exclude, but no search`);
      else if (!fields.readable.includes(field) || fields.descriptor.fields[field]?.value.kind !== 'text')
        problems.push(`${at}: exclude "${field}" is not a readable text field`);
      else exclude = { field, label: labelOf(field) };
    }
    const one = fallbackLabel(entity, 'name', o.locales, AI_TEXT_FALLBACK);
    const many = fallbackLabel(entity, 'namePlural', o.locales, AI_TEXT_FALLBACK);
    const table: Table<P> = {
      name,
      options,
      fields,
      where,
      shownOf:
        typeof shown === 'number'
          ? async () => shown
          : async (ctx) => checkShown(await shown(ctx.caller, ctx.platform)),
      choices,
      subject: {
        subject: `The visitor describes the ${many} they look for`,
        question: `How well does this ${one} fit what the visitor describes?`,
      },
      textOf: rowTextOf(fields, choices, labelOf, extensions),
      group,
      extensions,
      exclude,
    };
    for (const verb of new Set(options.verbs)) byVerb.get(verb)?.push(table);
  }
  for (const name of Object.keys(o.approval ?? {}))
    if (!o.tables[name]?.verbs.includes('update')) problems.push(`approval: "${name}" is no table with update`);

  const builders: Readonly<Record<AIEntityVerb, (tables: readonly Table<P>[], o: EntityCapabilitiesOptions<P>) => Capability<P>>> = {
    browse: browseCapability,
    search: searchCapability,
    get: getCapability,
    update: updateCapability,
  };
  const capabilities: Capability<P>[] = [];
  if (problems.length === 0)
    for (const verb of AI_ENTITY_VERBS) {
      const tables = byVerb.get(verb)!;
      if (tables.length > 0) capabilities.push(builders[verb](tables, o));
    }

  const texts = entityMessages(
    Object.entries(o.tables).flatMap(([table, options]) => {
      const entity = byCollection.get(table);
      return entity ? [{ table, entity, verbs: options.verbs }] : [];
    }),
    o.locales,
    AI_TEXT_FALLBACK
  );
  problems.push(...texts.problems);
  if (problems.length > 0) throw new Error(`entityCapabilities:\n- ${problems.join('\n- ')}`);
  return { capabilities, messages: texts.messages };
}
