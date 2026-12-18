// packages/functions/src/shared/ai/capabilities/define.ts

/**
 * @fileoverview Defining capabilities and the app's AI (`defineCapability`, `defineAI`)
 * @description A capability is an endpoint with a description and one `when`: MCP Tool field
 * names, Valibot schemas, MCP annotations, a handler. Built-ins and the app's own capabilities
 * have the same shape. `defineAI` gathers them with the app's facts, permissions, welcome,
 * formats and texts, and refuses at definition (it throws, listing every problem) what would
 * otherwise fail open or fail in front of a visitor: a `when` naming an undeclared fact or
 * comparing it with the wrong type, a fill naming an undeclared fact or an unknown field, a
 * required field the chatbot cannot ask (outside the MCP elicitation subset) in a capability the
 * chat offers (`offeredOn` `chat` or `button`), a password in chat, a named format the
 * app did not declare or one inside a nested field (its server check would be skipped), a
 * browser capability offered on `api` or `mcp`, duplicate or reserved names, an action naming no
 * capability or one not offered on `button`, no unconditional welcome, a
 * welcome variant without a unique `id` (the editor's button overrides are keyed by it), a
 * persona with a duplicate id, an undeclared or mistyped fact, or a permission left unset, an
 * approval default other than `auto` / `manual`, a table's `when` or approval that would fail the
 * same way, a button naming a table its capability does not have or does not offer on `button`.
 * Two things decide whether a capability can be used: `offeredOn` (where: {@link AI_PLACES}) and
 * `when` (who), read together by every entry ({@link isOffered}, `unitAllowed`).
 * A welcome line over `AI_LIMITS.WELCOME_TEXT_MAX` (W9) is only warned: a cosmetic limit never
 * stops the bot.
 * A capability over tables (`tables`: the entity verbs of `entityCapabilities`) is one endpoint
 * taking the table as its `table` argument; each table is a unit of its own (`"<verb>.<table>"`:
 * its `when`, the editor's switch, its approval, its use), read through {@link capabilityUnits}.
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import {
  AI_DEFAULT_PERMISSIONS,
  AI_LIMITS,
  AI_PLACES,
  MCP_DEFAULT_ANNOTATIONS,
  UPLOAD_PATH_SEGMENT,
} from '@donotdev/core/server';
import type {
  Action,
  AIFileField,
  AIPlace,
  CapabilityCaller,
  CallerIdentity,
  CapabilityAnnotations,
  CapabilityResult,
  CardAction,
  ClientFill,
  FactValue,
  HistoryItem,
  JsonSchema,
  ServerRateLimitConfig as RateLimitConfig,
  When,
} from '@donotdev/core/server';

import { fileFieldsOf } from './files.js';
import type { CapabilityInput } from './files.js';
import type { ChatRouteJev } from './route.js';
import {
  isElicitationField,
  objectFields,
  toCapabilitySchema,
} from './schema.js';
import type { AIStores, AITask, ApprovalMode } from './stores.js';
import type { Messages, TextParams } from './translate.js';
import { validateWhen } from './when.js';
import type { FactType } from './when.js';

/**
 * The entry a call came through: `http`, the `ai/<name>` paths (the chatbot widget, the
 * capability screens and OpenAPI clients share one path and one session token, so they cannot be
 * told apart and are one channel), or `mcp`, the MCP wrapper (`ai/mcp`). Set by the entry, never
 * by the caller. With `act` (an agent acting for its user, `byAgent`), it says whether a person
 * or an agent calls: what only a person may do (settle an approval task, lower an approval mode)
 * is refused to an agent.
 */
export type AIChannel = 'http' | 'mcp';

/** What a handler gets besides its validated input. Holds no session: state is in `stores`. */
export interface CapabilityContext<P> {
  caller: CapabilityCaller;
  /** The entry the call came through (see {@link AIChannel}); a task approved later: the approver's. */
  channel: AIChannel;
  contextId: string;
  /** The call's key for a writing capability; null for a read-only one. */
  idempotencyKey: string | null;
  language: string;
  /** Model context only: never the basis of a permission or a business fact. */
  history: readonly HistoryItem[];
  /** The request's texts (framework < app < editor overrides). */
  t: (key: string, params?: TextParams) => string;
  /**
   * The text of an optional key through the same layers, or undefined when none holds it (a
   * table's own reply line over its verb's: `capability.<verb>.<table>.found`).
   */
  find: (key: string, params?: TextParams) => string | undefined;
  /**
   * The app's AI this call runs in: its capabilities, texts, welcome, scope and personas. The
   * admin function's operations read it to show and check the bot as the code defines it.
   */
  ai: AIView<P>;
  /** The framework's texts of a language, flat (the first text layer; `RunDeps.frameworkTexts`). */
  frameworkTexts: (language: string) => Messages | undefined;
  stores: AIStores;
  /** The adapter's request context (provider-specific, opaque here). */
  platform: P;
  /** The Jev client the adapter injected (built-ins that match or check text with Jev). */
  jev: ChatRouteJev;
  /** The run's clock (task expiry is read against it). */
  now: () => Date;
  /**
   * Counts one typed text against the caller's `route` limit (the budget of `route`), before a
   * built-in sends the visitor's words to Jev or a model; throws `rate-limit-exceeded` (429)
   * over it. A button press (no model call) costs only the capability's own, cheap, limit.
   */
  limitTyped: () => Promise<void>;
  /**
   * Every declared permission the caller holds (`can:<p>` true; an agent holds its user's):
   * what content rows are filtered on, in the store (V2 section 3). Resolved once per call.
   */
  permissions: () => Promise<readonly string[]>;
  /**
   * Whether the caller may use the admin's test mode (`isTester`: a person whose own facts pass
   * the app's `testers`, never the persona's of a test call). Resolved on demand.
   */
  canTest: () => Promise<boolean>;
  /**
   * Runs an approved task's stored input through its capability's handler, as the requester
   * (their facts, `when` and the editor's switch checked again; their language), the task id as
   * the idempotency key. The admin function's `approve` calls it after winning the task's
   * transition.
   */
  runTask: (task: AITask) => Promise<CapabilityResult>;
}

/**
 * What an operation of the admin function (`shared/ai/admin`) gets for its caller: the part of
 * {@link CapabilityContext} that is not a chat call's (no conversation, key, history, typed-text
 * budget or held permissions). Built by the same code as a capability's (`callerContext`), so the
 * texts, the app's AI, the stores, the tester check and the task runner are the same.
 */
export type AIAdminContext<P> = Pick<
  CapabilityContext<P>,
  | 'caller'
  | 'channel'
  | 'language'
  | 't'
  | 'find'
  | 'ai'
  | 'frameworkTexts'
  | 'stores'
  | 'platform'
  | 'now'
  | 'canTest'
  | 'runTask'
>;

/** How a field is filled without asking: by the client, or by the server from a caller fact. */
export type ServerFill = ClientFill | { fact: string };

/**
 * One table of a capability over tables (an entity verb): who may use the capability on it, its
 * write's approval, where it is offered. Gated like a capability of its own under the name
 * `"<capability>.<table>"` (the editor's switch, `BotSettings.disabled` and `approval`).
 */
export interface CapabilityTable {
  /** Who may use the capability on this table, over the caller's facts; absent: everyone. */
  when?: When;
  /** Manual approval of a write on this table (as {@link CapabilityDefinition.approval}). */
  approval?: { ttlMs: number; default?: ApprovalMode };
  /** Where the capability is offered on this table; absent: where the capability is. */
  offeredOn?: readonly AIPlace[];
  /** The buttons of this table's cards (`cards.actions`), checked by `defineAI` as any configured button. */
  actions?: readonly CardAction[];
}

/** A capability (or one of its tables) as one gated unit: its name, places, condition and approval. */
export interface CapabilityUnit<P> {
  cap: Capability<P>;
  /** The table of a capability over tables; null for any other. */
  table: string | null;
  /** `cap.name`, or `"<cap.name>.<table>"`: the name its switch, approval and use go by. */
  name: string;
  /** Where it is offered: the table's own places, else the capability's. */
  offeredOn: readonly AIPlace[];
  /** The table's condition (the capability's own `when` is checked too); undefined: none. */
  when?: When;
  approval?: { ttlMs: number; default?: ApprovalMode };
}

/** Who wrote a capability: the framework (built-ins, entity verbs) or the app. */
export type CapabilityOrigin = 'framework' | 'app';

/** Input schemas are flat Valibot objects: each property is a step, a fill or an agent's argument. */
export type CapabilityInputSchema =
  | v.ObjectSchema<v.ObjectEntries, undefined>
  | v.StrictObjectSchema<v.ObjectEntries, undefined>;

/**
 * The questions of one caller's card (`CapabilityDefinition.asks`): JSON Schema keywords laid over
 * the input schema's properties (the caller's choices, `AI_WHEN_MARKER`,
 * `AI_REQUIRED_WHEN_MARKER`), and the fields the chat must ask besides the schema's required ones.
 */
export interface CapabilityAsks {
  properties: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  required: readonly string[];
}

/** What an app (or a built-in) writes to define a server capability. */
export interface CapabilityDefinition<
  I extends CapabilityInputSchema,
  O extends v.GenericSchema,
  P,
> {
  /** Unique id: MCP `Tool.name`, OpenAPI `operationId`, path `ai/<name>`. */
  name: string;
  /** Jev routes free text with it, agents read it. Absent: typed text never reaches it. */
  description?: string;
  /** Who may call it now, over the caller's facts; absent = everyone. Server only. */
  when?: When;
  /**
   * Where it is offered ({@link AI_PLACES}); absent: everywhere. `when` says who, `offeredOn` where:
   *   - without `chat`: never a router candidate;
   *   - without `button`: never a button (`allowedActions` drops it; `defineAI` and
   *     `botSettingsPublish` refuse one naming it);
   *   - with neither: no `list` card (the chat and the generated capability screens), and its
   *     input may be any Valibot schema: `['api', 'mcp']` is for an operation whose input the chat
   *     cannot ask, lists and nested objects (a parcel label's line ids and box). `defineAI`
   *     refuses such a required field in a capability the chat offers;
   *   - without `api`: not in `describe` nor OpenAPI (nothing published; a person's own call to
   *     `POST ai/<name>`, the path the chat window uses too, still answers);
   *   - without `mcp`: not in MCP `tools/list` nor the llms.txt summary, and refused to an agent
   *     (`byAgent`), whatever the entry.
   * The editor's switch and approval apply everywhere alike. A missing or wrong field is a
   * validation error (`isError` + issues), never an `input_required` (MCP elicitation asks flat
   * fields only). The published JSON Schema may be looser than the Valibot schema
   * (`toCapabilitySchema` leaves out what it cannot express): the server validates with Valibot.
   */
  offeredOn?: readonly AIPlace[];
  inputSchema: I;
  outputSchema: O;
  /** MCP hints, defaults `MCP_DEFAULT_ANNOTATIONS`. `readOnlyHint: false` = summary, [Envoyer], key. */
  annotations?: CapabilityAnnotations;
  fill?: Readonly<Partial<Record<keyof v.InferOutput<I> & string, ServerFill>>>;
  /**
   * Manual approval is possible: `ttlMs` is the task's expiry, `default` the mode the code
   * declares (absent: `auto`). The editor's setting (`BotSettings.approval`) wins over it
   * (`approvalOf`); a money or account write declares `default: 'manual'`, so it waits for a
   * person until the editor switches it to automatic, which an agent can never do.
   */
  approval?: { ttlMs: number; default?: ApprovalMode };
  /**
   * A capability over tables (the entity verbs): its tables by name, the input's `table` field a
   * picklist of them. Each table is gated as a unit of its own (see {@link CapabilityTable}):
   * `runCapability`, `list`, `route` and every button check the call's table; approval is per
   * table (`approval` of the capability is then not used).
   */
  tables?: Readonly<Record<string, CapabilityTable>>;
  /** Set by the framework's factories (built-ins, entity verbs); absent: the app's own. */
  framework?: true;
  /**
   * The capability's own default limits (a built-in that calls Jev or a model is priced like
   * `route`); absent: `AI_ROUTE.CHEAP_RATE_LIMIT`. The app's `AIDefinition.rateLimits` win.
   */
  rateLimits?: { user: RateLimitConfig; guest: RateLimitConfig };
  /**
   * The widget's own call (a rating, reading History): no message of the conversation and no
   * act, so its chat turn stores no `message` (the conversation a signed-in visitor continues).
   * It says how the call is logged, not where it is offered (`offeredOn`).
   */
  widget?: true;
  /**
   * The storage folder of its file arguments ({@link aiFile} fields): the collection whose
   * entity's private files field holds them, so that entity's storage rules decide who reads
   * them (`ai_reports` for `problem`'s photos). Files go to `<files>/<account>/` in the private
   * bucket, uploaded first (`upload_required`, `files.ts`). Required with a file field, refused
   * without one.
   */
  files?: string;
  /**
   * What the chat asks this caller beyond the published schema (see {@link CapabilityAsks}),
   * resolved when `list` builds their card: a choice only the server knows (their own orders) is
   * asked in its place among the steps, with the others, instead of by `input_required` after
   * them. Only the chat reads it: MCP and OpenAPI keep the schema, so the handler still asks an
   * agent (`input_required`) and still checks every answer.
   */
  asks?: (
    caller: CapabilityCaller,
    platform: P,
    language: string
  ) => Promise<CapabilityAsks>;
  /**
   * The chat asks its questions together, on one form ended by [Envoyer], rather than one step at
   * a time and a summary: a write whose questions hang together (what, why, which). Only the chat
   * reads it.
   */
  form?: true;
  handler: (
    input: CapabilityInput<v.InferOutput<I>>,
    ctx: CapabilityContext<P>
  ) => Promise<CapabilityResult<v.InferOutput<O>>>;
}

/** A capability as the server holds it (generics erased). */
export interface CapabilitySpec<P> {
  readonly name: string;
  readonly browser: boolean;
  /** Where it is offered (see `CapabilityDefinition.offeredOn`); a table may narrow its own. */
  readonly offeredOn: readonly AIPlace[];
  readonly description?: string;
  readonly when?: When;
  readonly inputSchema: CapabilityInputSchema;
  /** Null for a browser capability (nothing runs on the server). */
  readonly outputSchema: v.GenericSchema | null;
  readonly annotations: Required<CapabilityAnnotations>;
  readonly fill: Readonly<Record<string, ServerFill>>;
  readonly approval?: { ttlMs: number; default?: ApprovalMode };
  readonly tables?: Readonly<Record<string, CapabilityTable>>;
  /** Who wrote it (`CapabilityDefinition.framework`). */
  readonly origin: CapabilityOrigin;
  readonly rateLimits?: { user: RateLimitConfig; guest: RateLimitConfig };
  readonly widget?: true;
  /** Its file arguments and their folder (`CapabilityDefinition.files`); absent: none. */
  readonly files?: { readonly folder: string; readonly fields: Readonly<Record<string, AIFileField>> };
  /** JSON Schema 2020-12 of the input (fact-filled fields included). */
  readonly inputJson: JsonSchema;
  readonly outputJson: JsonSchema | null;
  /** The questions of one caller's card (`CapabilityDefinition.asks`). */
  asks?(caller: CapabilityCaller, platform: P, language: string): Promise<CapabilityAsks>;
  /** The chat asks it as one form (`CapabilityDefinition.form`). */
  readonly form?: true;
  // method syntax: a capability of any platform fits an AI of a given one
  handler?(input: unknown, ctx: CapabilityContext<P>): Promise<CapabilityResult>;
}

/** A defined capability. */
export interface Capability<P = unknown> {
  readonly name: string;
  /** A browser action: a button only, never called on the server, never in MCP / OpenAPI. */
  readonly browser: boolean;
  readonly spec: CapabilitySpec<P>;
}

/** An app fact: its type, how it reads in words and how the server resolves it from the caller. */
export interface FactDeclaration<P> {
  type: FactType;
  /**
   * Text key of the fact's condition as the app's `when`s use it, in words (an `orderCount`
   * above zero: « if they have already ordered »). Required: the admin views (`botCapabilities`
   * rows' `conditions`) say what a capability depends on when a persona's preset leaves the fact
   * open, in the draft's texts. Checked at `defineAI`: a non-empty string.
   */
  condition: string;
  resolve: (identity: CallerIdentity, platform: P) => Promise<FactValue>;
}

/** A router fallback when Jev is down: picks a candidate id, or fails. */
export type RouteClassifier = (request: {
  text: string;
  candidates: readonly { id: string; meaning: string }[];
}) => Promise<{ target: string; confidence: number }>;

/**
 * One welcome variant: the bot's first message for the callers its `when` holds for. `id` is
 * stable (the editor's button overrides, `BotSettings.welcome`, are keyed by it, never by
 * position); `text` and an action's `title` are text keys.
 */
export interface AIWelcomeVariant {
  /** Stable id (`pro`, `guest`): letters, digits, `_` and `-`, unique among the variants. */
  id: string;
  when?: When;
  text: string;
  actions?: readonly Action[];
}

/**
 * A named caller preset (guest, signed in, pro, admin): the facts such a caller holds, evaluated
 * by the same `when` rule as a real caller's (`whenHoldsFor`). The admin views show which
 * capabilities and which welcome each persona gets. Every `can:<permission>` fact is set; an app
 * fact that depends on the caller (a count) may be left out: a condition naming it is reported as
 * depending on it, never guessed.
 */
export interface AIPersona {
  /** Stable id (`guest`, `pro`): letters, digits, `_` and `-`, unique among the personas. */
  id: string;
  /** Text key of its name, in the admin views. */
  label: string;
  /** Fact name → value (`can:signed-in`, `orderCount`), each a declared fact of its type. */
  facts: Readonly<Record<string, FactValue>>;
  /**
   * Text key of how a person gets this account type (« create an account, ask for pro access in
   * My account, the shop validates »). Absent: nothing to tell. Read for the accounts an agent may
   * act for (signed in, not admin): the « For AI agents » section of `llms.txt` (`GET ai/agents`)
   * and the MCP `server/discover` / `initialize` `instructions`.
   */
  access?: string;
}

/** The app's AI: one bot, its capabilities, facts, permissions and texts. */
export interface AIDefinition<P> {
  /** The bot's id: what its stored rows carry, and the tenant's id in an app with one bot per tenant. */
  bot: string;
  /** The name agents read (MCP server, OpenAPI title). Default: `bot`. */
  name?: string;
  capabilities: readonly Capability<P>[];
  /**
   * Permission strings the app's whens check (`can:<p>`). `AI_DEFAULT_PERMISSIONS` (`signed-in`,
   * `admin`) are always declared.
   */
  permissions?: readonly string[];
  /**
   * The app's authorization, on the server: whether this caller holds `permission`. The
   * framework never decides it (no role, no bypass); it only reads the answer as the fact
   * `can:<permission>`. A throw denies.
   */
  can: (permission: string, identity: CallerIdentity, platform: P) => Promise<boolean>;
  facts?: Readonly<Record<string, FactDeclaration<P>>>;
  /** Who calls (`sub`, `act`), when the adapter's verified session is not the app's answer. */
  resolveCaller?: (platform: P) => Promise<CallerIdentity>;
  /**
   * First variant whose `when` holds; the last one has no `when`. `text` (and an action's
   * `title`) is a text key, rendered by `list` through the text layers (so the editor can
   * override it per language). The editor may replace a variant's buttons, by its `id`
   * (`BotSettings.welcome`, merged by `scriptOf`).
   */
  welcome: readonly AIWelcomeVariant[];
  /** Named caller presets, in order (see {@link AIPersona}). Absent: none. */
  personas?: readonly AIPersona[];
  /** Whether typing is open (absent = always). */
  typing?: When;
  /**
   * Who may use the test mode of the bot's own endpoints (`AITestMode`: a persona's facts, the
   * draft settings, writes blocked, a debug line per turn), over the caller's own facts (the
   * app's admins). Absent: the test mode is refused to everyone.
   */
  testers?: When;
  /**
   * Typed messages routed per conversation context (cost and abuse cap); once reached, typing
   * closes for that context (`list.typing` false, `route` answers `blocked`). Absent = no cap.
   */
  sessionCap?: number;
  /**
   * The buttons the router's `offtopic` and `gibberish` replies offer, each filtered by its target's
   * `when`. The editor may replace the list (`BotSettings.scope`, merged by `scriptOf`).
   */
  scope?: readonly Action[];
  /** Named string formats (`v.metadata({ format: 'orderNumber' })`), checked on the server too. */
  formats?: Readonly<Record<string, { pattern: string }>>;
  /** The app's texts per language (dotted keys), over the framework's. */
  messages?: Readonly<Record<string, Messages>>;
  jev: { model: string; fallback?: RouteClassifier };
  /** Per capability (or `route`): limits of a signed-in caller and of a guest. */
  rateLimits?: Readonly<Record<string, { user: RateLimitConfig; guest: RateLimitConfig }>>;
}

/**
 * What a handler reads of the app's AI (`CapabilityContext.ai`): its capabilities and the parts of
 * its definition that take no platform. The callbacks that take one (`can`, `facts`,
 * `resolveCaller`) stay out: a context holding them would be invariant in its platform, and so
 * would every capability, while a capability of any platform must fit an AI of a given one (see
 * `CapabilitySpec.handler`). Every `AIRegistry` is an `AIView`.
 */
export interface AIView<P> {
  readonly definition: Pick<AIDefinition<unknown>, 'bot' | 'welcome' | 'scope' | 'personas' | 'messages'>;
  readonly capabilities: readonly Capability<P>[];
  get(name: string): Capability<P> | undefined;
  /** Each app fact's condition in words (`FactDeclaration.condition`, a text key), by fact name: the platform-free part of `facts`. */
  readonly factConditions: ReadonlyMap<string, string>;
}

/** A validated AI definition. */
export interface AIRegistry<P> extends AIView<P> {
  readonly definition: AIDefinition<P>;
  readonly capabilities: readonly Capability<P>[];
  get(name: string): Capability<P> | undefined;
  /** Every declared fact and its type (`can:<p>` included). */
  readonly facts: ReadonlyMap<string, FactType>;
  /** Every declared permission (default levels included). */
  readonly permissions: readonly string[];
  /** Named formats, compiled. */
  readonly formats: ReadonlyMap<string, RegExp>;
}

/**
 * JSON Schema 2020-12's own formats: Valibot emits them from its validation actions (`v.uuid()`,
 * `v.email()`...), which check them. Any other format is an app's named format and must be declared.
 */
const JSON_SCHEMA_FORMATS: ReadonlySet<string> = new Set([
  'date-time', 'date', 'time', 'duration', 'email', 'idn-email', 'hostname', 'idn-hostname',
  'ipv4', 'ipv6', 'uri', 'uri-reference', 'iri', 'iri-reference', 'uuid', 'uri-template',
  'json-pointer', 'relative-json-pointer', 'regex',
]);

/** The input field of a capability over tables naming the table of the call. */
export const TABLE_FIELD = 'table';

/** The unit name of a capability on one table: `"<capability>.<table>"` (`browse.orders`). */
export function tableUnitName(capability: string, table: string): string {
  return `${capability}.${table}`;
}

/**
 * A capability's gated units: itself, or one per table of a capability over tables (see
 * {@link CapabilityUnit}). What the switches, approvals, the router's candidates and the admin's
 * rows go by.
 *
 * @param cap - The capability
 * @returns Its units, in table order
 */
export function capabilityUnits<P>(cap: Capability<P>): CapabilityUnit<P>[] {
  const { tables, approval, offeredOn } = cap.spec;
  if (!tables) return [{ cap, table: null, name: cap.name, offeredOn, ...(approval ? { approval } : {}) }];
  return Object.entries(tables).map(([table, t]) => ({
    cap,
    table,
    name: tableUnitName(cap.name, table),
    offeredOn: t.offeredOn ?? offeredOn,
    ...(t.when ? { when: t.when } : {}),
    ...(t.approval ? { approval: t.approval } : {}),
  }));
}

/** The places of the chat window: typed text and its buttons. */
export const CHAT_PLACES = ['chat', 'button'] as const satisfies readonly AIPlace[];

/**
 * Whether a unit is offered on one of these places: the one reading of `offeredOn`.
 *
 * @param unit - The unit ({@link capabilityUnits})
 * @param places - The places asked
 * @returns True when it is offered on at least one
 */
export function isOffered(unit: Pick<CapabilityUnit<unknown>, 'offeredOn'>, places: readonly AIPlace[]): boolean {
  return places.some((place) => unit.offeredOn.includes(place));
}

/**
 * The table a call names, when the capability is over tables and has it; else undefined.
 *
 * @param cap - The capability
 * @param args - The call's (or a button's) arguments, unchecked
 * @returns The table
 */
export function tableOf<P>(cap: Capability<P>, args: Readonly<Record<string, unknown>> | undefined): string | undefined {
  const table = args?.[TABLE_FIELD];
  const { tables } = cap.spec;
  return tables && typeof table === 'string' && Object.hasOwn(tables, table) ? table : undefined;
}

/**
 * The unit a call (or a button) runs as: the capability's own, or its table's (the call's
 * `table`). A capability over tables called without a known table has no unit: its input
 * validation refuses the call.
 *
 * @param cap - The capability
 * @param args - The call's arguments, unchecked
 * @returns The unit, or undefined
 */
export function unitOf<P>(cap: Capability<P>, args: Readonly<Record<string, unknown>> | undefined): CapabilityUnit<P> | undefined {
  const table = tableOf(cap, args);
  return capabilityUnits(cap).find((unit) => unit.table === (cap.spec.tables ? table : null));
}

/** Path segments of the `ai` function that are not capabilities. */
const RESERVED_NAMES = new Set(['list', 'route', 'mcp', 'describe', 'openapi', 'agents']);

/** MCP tool name, also a URL path segment. */
export const NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

/**
 * Defines a server capability. The JSON Schemas are emitted here, once.
 *
 * @param def - The definition
 * @returns The capability
 * @throws {Error} The name is not a valid tool name, a fill names no input field, or `files` is
 *   missing for a file field, set without one, or not one storage folder
 *
 * @example
 * ```typescript
 * const bug = defineCapability({
 *   name: 'bug',
 *   description: 'Reporting something broken in the site or the app',
 *   inputSchema: v.object({ text: v.pipe(v.string(), v.maxLength(4000)), page: v.string() }),
 *   outputSchema: v.object({ received: v.literal(true) }),
 *   annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
 *   fill: { page: 'page' },
 *   handler: async (input, ctx) => ({ resultType: 'complete', structuredContent: { received: true } }),
 * });
 * ```
 */
export function defineCapability<
  I extends CapabilityInputSchema,
  O extends v.GenericSchema,
  P = unknown,
>(def: CapabilityDefinition<I, O, P>): Capability<P> {
  checkName(def.name);
  const fill = (def.fill ?? {}) as Readonly<Record<string, ServerFill>>;
  for (const field of Object.keys(fill))
    if (!(field in def.inputSchema.entries))
      throw new Error(`capability "${def.name}": fill "${field}" is not an input field`);
  if (def.tables) {
    if (Object.keys(def.tables).length === 0) throw new Error(`capability "${def.name}": tables is empty`);
    if (!(TABLE_FIELD in def.inputSchema.entries))
      throw new Error(`capability "${def.name}": a capability over tables needs a "${TABLE_FIELD}" input field`);
  }
  const inputJson = toCapabilitySchema(def.inputSchema);
  const fileFields = fileFieldsOf(inputJson);
  const hasFiles = Object.keys(fileFields).length > 0;
  if (hasFiles !== (def.files !== undefined))
    throw new Error(
      hasFiles
        ? `capability "${def.name}": file fields need files (the storage folder they go to)`
        : `capability "${def.name}": files is set but no input field takes a file (aiFile)`
    );
  if (def.files !== undefined && !UPLOAD_PATH_SEGMENT.test(def.files))
    throw new Error(`capability "${def.name}": files "${def.files}" is not one storage folder`);
  const spec: CapabilitySpec<P> = {
    name: def.name,
    browser: false,
    offeredOn: def.offeredOn ?? AI_PLACES,
    description: def.description,
    when: def.when,
    inputSchema: def.inputSchema,
    outputSchema: def.outputSchema,
    annotations: { ...MCP_DEFAULT_ANNOTATIONS, ...def.annotations },
    fill,
    approval: def.approval,
    tables: def.tables,
    origin: def.framework ? 'framework' : 'app',
    rateLimits: def.rateLimits,
    widget: def.widget,
    ...(def.files !== undefined ? { files: { folder: def.files, fields: fileFields } } : {}),
    inputJson,
    outputJson: toCapabilitySchema(def.outputSchema),
    ...(def.asks ? { asks: def.asks } : {}),
    ...(def.form ? { form: true as const } : {}),
    // why: the input is parsed with def.inputSchema before any call, and its files replaced by the
    // stored ones (`takeUploads`), so it is CapabilityInput<InferOutput<I>>
    handler: def.handler as CapabilitySpec<P>['handler'],
  };
  return { name: def.name, browser: false, spec };
}

/**
 * The hints of a browser action by default: it opens or shows something in the visitor's browser
 * and changes nothing (read-only, not destructive, closed world). The MCP defaults
 * (`MCP_DEFAULT_ANNOTATIONS`: a destructive write) are for an unannotated server tool; applied to
 * a button they marked « open the cart » destructive in the console.
 */
const BROWSER_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const satisfies Required<CapabilityAnnotations>;

/**
 * Defines a browser action (open the cart, open sign-up): offered in the chat window only
 * ({@link CHAT_PLACES}), run by the host's browser handler on the visitor's press (typed text
 * offers the button, it never runs it). Never called on the server, never in the MCP / OpenAPI
 * description. Hints default to `BROWSER_ANNOTATIONS` (read-only).
 *
 * @param def - Name, condition, button arguments schema, hints
 * @returns The capability
 */
export function defineBrowserCapability(def: {
  name: string;
  when?: When;
  inputSchema?: CapabilityInputSchema;
  annotations?: CapabilityAnnotations;
  /** Set by the framework's factories (the `contact` built-in's e-mail); absent: the app's own. */
  framework?: true;
}): Capability<never> {
  checkName(def.name);
  const inputSchema = def.inputSchema ?? v.object({});
  return {
    name: def.name,
    browser: true,
    spec: {
      name: def.name,
      browser: true,
      offeredOn: CHAT_PLACES,
      when: def.when,
      inputSchema,
      outputSchema: null,
      annotations: { ...BROWSER_ANNOTATIONS, ...def.annotations },
      origin: def.framework ? 'framework' : 'app',
      fill: {},
      inputJson: toCapabilitySchema(inputSchema),
      outputJson: null,
    },
  };
}

/**
 * The `format` of every field nested in a property (object properties, array items, record
 * values, union members), with its dotted path; the property's own format is not one.
 */
function nestedFormats(property: unknown, path: string): [string, string][] {
  const found: [string, string][] = [];
  const visit = (node: unknown, at: string, nested: boolean) => {
    if (typeof node !== 'object' || node === null || Array.isArray(node)) return;
    const schema = node as Record<string, unknown>;
    if (nested && typeof schema.format === 'string') found.push([at, schema.format]);
    if (typeof schema.properties === 'object' && schema.properties !== null)
      for (const [key, child] of Object.entries(schema.properties)) visit(child, `${at}.${key}`, true);
    visit(schema.items, `${at}[]`, true);
    visit(schema.additionalProperties, `${at}.*`, true);
    for (const list of [schema.anyOf, schema.oneOf])
      if (Array.isArray(list)) for (const member of list) visit(member, at, nested);
  };
  visit(property, path, false);
  return found;
}

function checkName(name: string): void {
  if (!NAME_PATTERN.test(name))
    throw new Error(`capability name "${name}" must match ${NAME_PATTERN}`);
  if (RESERVED_NAMES.has(name))
    throw new Error(`capability name "${name}" is reserved (an ai/${name} path)`);
}

/**
 * Validates and gathers the app's AI. Throws ONE error listing every problem found.
 *
 * @param def - The definition
 * @returns The registry the endpoints run on
 * @throws {Error} Any invalid name, when, fill, schema, action, welcome, persona or format
 */
export function defineAI<P>(def: AIDefinition<P>): AIRegistry<P> {
  const problems: string[] = [];
  const byName = new Map<string, Capability<P>>();
  for (const cap of def.capabilities) {
    if (byName.has(cap.name)) problems.push(`capability "${cap.name}" is defined twice`);
    byName.set(cap.name, cap);
  }

  const permissions = [
    ...new Set([
      ...Object.values(AI_DEFAULT_PERMISSIONS),
      ...(def.permissions ?? []),
    ]),
  ];
  const facts = new Map<string, FactType>();
  for (const p of permissions) facts.set(`can:${p}`, 'boolean');
  for (const [name, fact] of Object.entries(def.facts ?? {})) {
    if (facts.has(name) || name.startsWith('can:'))
      problems.push(`fact "${name}" is reserved for can()`);
    else facts.set(name, fact.type);
    if (typeof fact.condition !== 'string' || fact.condition.length === 0)
      problems.push(`fact "${name}": condition must be a text key`);
  }

  const formats = new Map<string, RegExp>();
  for (const [name, { pattern }] of Object.entries(def.formats ?? {})) {
    try {
      formats.set(name, new RegExp(pattern));
    } catch {
      problems.push(`format "${name}": invalid pattern`);
    }
  }
  const formatNames = new Set(formats.keys());

  const checkWhen = (when: When | undefined, path: string) => {
    if (when) problems.push(...validateWhen(when, facts, path));
  };
  const checkActions = (actions: readonly Action[] | undefined, path: string) => {
    for (const action of actions ?? []) {
      const target = byName.get(action.name);
      if (!target) {
        problems.push(`${path}: action "${action.name}" names no capability`);
        continue;
      }
      const unit = unitOf(target, action.arguments);
      if (!unit) problems.push(`${path}: action "${action.name}" names no table of it (arguments.${TABLE_FIELD})`);
      else if (!isOffered(unit, ['button']))
        problems.push(`${path}: action "${unit.name}" is not offered as a button (offeredOn)`);
    }
  };

  for (const cap of byName.values()) {
    const { spec } = cap;
    const at = `capability "${cap.name}"`;
    if (cap.browser && isOffered(spec, ['api', 'mcp']))
      problems.push(`${at}: a browser capability is never offered on api or mcp (nothing runs on the server)`);
    checkWhen(spec.when, `${at} when`);
    const { properties, required } = objectFields(spec.inputJson);
    for (const [field, property] of Object.entries(properties)) {
      const format = (property as { format?: unknown }).format;
      if (format === 'password')
        problems.push(`${at}: field "${field}" is a password (never in chat: return a link action)`);
      // an undeclared named format would go unchecked on the server: refused (fail-closed)
      else if (typeof format === 'string' && !JSON_SCHEMA_FORMATS.has(format) && !formats.has(format))
        problems.push(`${at}: field "${field}" has format "${format}", not declared in formats`);
      // the server checks named formats (and refuses passwords) at the top level only: any
      // format Valibot does not check itself is refused deeper
      for (const [path, nested] of nestedFormats(property, field))
        if (!JSON_SCHEMA_FORMATS.has(nested))
          problems.push(`${at}: field "${path}" has format "${nested}" inside a nested field (checked at the top level only)`);
    }
    for (const [field, fill] of Object.entries(spec.fill))
      if (typeof fill === 'object' && !facts.has(fill.fact))
        problems.push(`${at}: fill "${field}" names undeclared fact "${fill.fact}"`);
    // the chat asks a required field as a step; a browser button, the API and MCP never do
    if (!cap.browser && capabilityUnits(cap).some((unit) => isOffered(unit, CHAT_PLACES)))
      for (const field of required)
        if (!(field in spec.fill) && !isElicitationField(properties[field], formatNames) && !spec.files?.fields[field])
          problems.push(`${at}: required field "${field}" cannot be asked in chat (outside the elicitation subset) and has no fill: fill it, or keep the capability out of the chat (offeredOn: ['api', 'mcp'])`);
    if (spec.tables && spec.approval)
      problems.push(`${at}: a capability over tables sets its approval per table`);
    for (const unit of capabilityUnits(cap)) {
      const where = unit.table === null ? at : `${at} table "${unit.table}"`;
      if (unit.table !== null) {
        checkWhen(unit.when, `${where} when`);
        checkActions(spec.tables![unit.table]!.actions, `${where} card actions`);
      }
      const { approval } = unit;
      if (approval && (spec.annotations.readOnlyHint || !(approval.ttlMs > 0)))
        problems.push(`${where}: approval needs a writing capability and a positive ttlMs`);
      const mode = approval?.default;
      if (mode !== undefined && mode !== 'auto' && mode !== 'manual')
        problems.push(`${where}: approval default must be "auto" or "manual"`);
    }
  }

  if (def.welcome.length === 0 || def.welcome[def.welcome.length - 1]?.when)
    problems.push('welcome: the last variant must have no when (the one every caller gets)');
  const checkId = (id: unknown, seen: Set<string>, path: string) => {
    if (typeof id !== 'string' || !NAME_PATTERN.test(id))
      problems.push(`${path}: id must match ${NAME_PATTERN}`);
    else if (seen.has(id)) problems.push(`${path}: id "${id}" is used twice`);
    else seen.add(id);
  };
  const welcomeIds = new Set<string>();
  def.welcome.forEach((w, i) => {
    checkId(w.id, welcomeIds, `welcome[${i}]`);
    checkWhen(w.when, `welcome[${i}] when`);
    checkActions(w.actions, `welcome[${i}]`);
    // W9: one short line, then the buttons. A recommendation, never a refusal (owner 2026-12-15:
    // a long text must not stop the bot): a longer line is warned once, as the app writes it in
    // each language (`list` renders that layer; `{{placeholders}}` count as written)
    for (const [language, texts] of Object.entries(def.messages ?? {}))
      for (const line of texts[w.text]?.split('\n') ?? [])
        if (line.length > AI_LIMITS.WELCOME_TEXT_MAX)
          console.warn(
            `defineAI("${def.bot}"): welcome[${i}] "${w.text}" (${language}): a line of ${line.length} characters, ${AI_LIMITS.WELCOME_TEXT_MAX} recommended`
          );
  });
  const personaIds = new Set<string>();
  (def.personas ?? []).forEach((persona, i) => {
    const at = `personas[${i}]`;
    checkId(persona.id, personaIds, at);
    if (typeof persona.label !== 'string' || persona.label.length === 0)
      problems.push(`${at}: label must be a text key`);
    if (persona.access !== undefined && (typeof persona.access !== 'string' || persona.access.length === 0))
      problems.push(`${at}: access must be a text key`);
    // a preset fact is checked like a condition comparing it (declared, of its type)
    for (const [fact, value] of Object.entries(persona.facts ?? {}))
      problems.push(...validateWhen({ fact, op: 'eq', value }, facts, `${at}.facts`));
    for (const permission of permissions)
      if (!Object.hasOwn(persona.facts ?? {}, `can:${permission}`))
        problems.push(`${at}: fact "can:${permission}" is not set (a persona sets every permission)`);
  });
  checkWhen(def.typing, 'typing');
  checkWhen(def.testers, 'testers');
  if (def.sessionCap !== undefined && !(Number.isInteger(def.sessionCap) && def.sessionCap > 0))
    problems.push('sessionCap: a positive integer');
  checkActions(def.scope, 'scope');
  for (const name of Object.keys(def.rateLimits ?? {}))
    if (name !== 'route' && !byName.has(name))
      problems.push(`rateLimits: "${name}" names no capability`);

  if (problems.length > 0)
    throw new Error(`defineAI("${def.bot}"):\n- ${problems.join('\n- ')}`);

  return {
    definition: def,
    capabilities: [...byName.values()],
    get: (name) => byName.get(name),
    factConditions: new Map(Object.entries(def.facts ?? {}).map(([name, fact]) => [name, fact.condition])),
    facts,
    permissions,
    formats,
  };
}
