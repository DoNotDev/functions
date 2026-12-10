// packages/functions/src/shared/ai/capabilities/define.ts

/**
 * @fileoverview Defining capabilities and the app's AI (`defineCapability`, `defineAI`)
 * @description A capability is an endpoint with a description and one `when`: MCP Tool field
 * names, Valibot schemas, MCP annotations, a handler. Built-ins and the app's own capabilities
 * have the same shape. `defineAI` gathers them with the app's facts, permissions, welcome,
 * formats and texts, and refuses at definition (it throws, listing every problem) what would
 * otherwise fail open or fail in front of a visitor: a `when` naming an undeclared fact or
 * comparing it with the wrong type, a fill naming an undeclared fact or an unknown field, a
 * required field the chatbot cannot ask (outside the MCP elicitation subset), a password in chat,
 * a named format the app did not declare (its server check would be skipped),
 * duplicate or reserved names, an action naming no capability, no unconditional welcome, a
 * welcome line over `AI_LIMITS.WELCOME_TEXT_MAX` (W9) in any language of the app's `messages`.
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import {
  AI_DEFAULT_PERMISSIONS,
  AI_LIMITS,
  MCP_DEFAULT_ANNOTATIONS,
} from '@donotdev/core/server';
import type {
  Action,
  Caller,
  CallerIdentity,
  CapabilityAnnotations,
  CapabilityResult,
  ClientFill,
  FactValue,
  HistoryItem,
  JsonSchema,
  ServerRateLimitConfig as RateLimitConfig,
  When,
} from '@donotdev/core/server';

import type { ChatRouteJev } from './route.js';
import {
  isElicitationField,
  objectFields,
  toCapabilitySchema,
} from './schema.js';
import type { AIStores, AITask } from './stores.js';
import type { Messages, TextParams } from './translate.js';
import { validateWhen } from './when.js';
import type { FactType } from './when.js';

/** What a handler gets besides its validated input. Holds no session: state is in `stores`. */
export interface CapabilityContext<P> {
  caller: Caller;
  contextId: string;
  /** The call's key for a writing capability; null for a read-only one. */
  idempotencyKey: string | null;
  language: string;
  /** Model context only: never the basis of a permission or a business fact. */
  history: readonly HistoryItem[];
  /** The request's texts (framework < app < editor overrides). */
  t: (key: string, params?: TextParams) => string;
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
   * Runs an approved task's stored input through its capability's handler, as the requester
   * (their facts, `when` and the editor's switch checked again; their language), the task id as
   * the idempotency key. The built-in `approve` calls it after winning the task's transition.
   */
  runTask: (task: AITask) => Promise<CapabilityResult>;
}

/** How a field is filled without asking: by the client, or by the server from a caller fact. */
export type ServerFill = ClientFill | { fact: string };

/** Input schemas are flat Valibot objects: each property is a step, a fill or an agent's argument. */
export type CapabilityInputSchema = v.ObjectSchema<v.ObjectEntries, undefined>;

/** What an app (or a built-in) writes to define a server capability. */
export interface CapabilityDefinition<
  I extends CapabilityInputSchema,
  O extends v.GenericSchema,
  P,
> {
  /** Unique id: MCP `Tool.name`, OpenAPI `operationId`, path `ai/<name>`. */
  name: string;
  /** Jev routes free text with it, agents read it. Absent: reachable by button only. */
  description?: string;
  /** Who may call it now, over the caller's facts; absent = everyone. Server only. */
  when?: When;
  inputSchema: I;
  outputSchema: O;
  /** MCP hints, defaults `MCP_DEFAULT_ANNOTATIONS`. `readOnlyHint: false` = summary, [Envoyer], key. */
  annotations?: CapabilityAnnotations;
  fill?: Readonly<Partial<Record<keyof v.InferOutput<I> & string, ServerFill>>>;
  /** Manual approval is possible (per-tenant mode); `ttlMs` is the task's expiry. */
  approval?: { ttlMs: number };
  /**
   * The capability's own default limits (a built-in that calls Jev or a model is priced like
   * `route`); absent: `AI_ROUTE.CHEAP_RATE_LIMIT`. The app's `AIDefinition.rateLimits` win.
   */
  rateLimits?: { user: RateLimitConfig; guest: RateLimitConfig };
  /**
   * The widget's own call (a rating, reading History): no message of the conversation and no
   * act, so its chat turn stores no `message` (the conversation a signed-in visitor continues).
   */
  widget?: true;
  handler: (
    input: v.InferOutput<I>,
    ctx: CapabilityContext<P>
  ) => Promise<CapabilityResult<v.InferOutput<O>>>;
}

/** A capability as the server holds it (generics erased). */
export interface CapabilitySpec<P> {
  readonly name: string;
  readonly browser: boolean;
  readonly description?: string;
  readonly when?: When;
  readonly inputSchema: CapabilityInputSchema;
  /** Null for a browser capability (nothing runs on the server). */
  readonly outputSchema: v.GenericSchema | null;
  readonly annotations: Required<CapabilityAnnotations>;
  readonly fill: Readonly<Record<string, ServerFill>>;
  readonly approval?: { ttlMs: number };
  readonly rateLimits?: { user: RateLimitConfig; guest: RateLimitConfig };
  readonly widget?: true;
  /** JSON Schema 2020-12 of the input (fact-filled fields included). */
  readonly inputJson: JsonSchema;
  readonly outputJson: JsonSchema | null;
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

/** An app fact: its type and how the server resolves it from the caller. */
export interface FactDeclaration<P> {
  type: FactType;
  resolve: (identity: CallerIdentity, platform: P) => Promise<FactValue>;
}

/** A router fallback when Jev is down: picks a candidate id, or fails. */
export type RouteClassifier = (request: {
  text: string;
  candidates: readonly { id: string; meaning: string }[];
}) => Promise<{ target: string; confidence: number }>;

/** The app's AI: one bot, its capabilities, facts, permissions and texts. */
export interface AIDefinition<P> {
  bot: string;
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
   * override it per language).
   */
  welcome: readonly { when?: When; text: string; actions?: readonly Action[] }[];
  /** Whether typing is open (absent = always). */
  typing?: When;
  /**
   * Typed messages routed per conversation context (cost and abuse cap); once reached, typing
   * closes for that context (`list.typing` false, `route` answers `blocked`). Absent = no cap.
   */
  sessionCap?: number;
  /** The buttons the router's `clarify` and `offtopic` replies offer, each filtered by its target's `when`. */
  scope?: readonly Action[];
  /** Named string formats (`v.metadata({ format: 'orderNumber' })`), checked on the server too. */
  formats?: Readonly<Record<string, { pattern: string }>>;
  /** The app's texts per language (dotted keys), over the framework's. */
  messages?: Readonly<Record<string, Messages>>;
  jev: { model: string; fallback?: RouteClassifier };
  /** Per capability (or `route`): limits of a signed-in caller and of a guest. */
  rateLimits?: Readonly<Record<string, { user: RateLimitConfig; guest: RateLimitConfig }>>;
}

/** A validated AI definition. */
export interface AIRegistry<P> {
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

/** Path segments of the `ai` function that are not capabilities. */
const RESERVED_NAMES = new Set(['list', 'route', 'mcp', 'describe', 'openapi']);

/** MCP tool name, also a URL path segment. */
const NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

/**
 * Defines a server capability. The JSON Schemas are emitted here, once.
 *
 * @param def - The definition
 * @returns The capability
 * @throws {Error} The name is not a valid tool name, or a fill names no input field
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
  const spec: CapabilitySpec<P> = {
    name: def.name,
    browser: false,
    description: def.description,
    when: def.when,
    inputSchema: def.inputSchema,
    outputSchema: def.outputSchema,
    annotations: { ...MCP_DEFAULT_ANNOTATIONS, ...def.annotations },
    fill,
    approval: def.approval,
    rateLimits: def.rateLimits,
    widget: def.widget,
    inputJson: toCapabilitySchema(def.inputSchema),
    outputJson: toCapabilitySchema(def.outputSchema),
    // why: the input is parsed with def.inputSchema before any call, so it is InferOutput<I>
    handler: def.handler as CapabilitySpec<P>['handler'],
  };
  return { name: def.name, browser: false, spec };
}

/**
 * Defines a browser action (open the cart, open sign-up): a button only, run by the host's
 * browser handler on the visitor's press. Never called on the server, never routed to run, never
 * in the MCP / OpenAPI description.
 *
 * @param def - Name, condition, button arguments schema, hints
 * @returns The capability
 */
export function defineBrowserCapability(def: {
  name: string;
  when?: When;
  inputSchema?: CapabilityInputSchema;
  annotations?: CapabilityAnnotations;
}): Capability<never> {
  checkName(def.name);
  const inputSchema = def.inputSchema ?? v.object({});
  return {
    name: def.name,
    browser: true,
    spec: {
      name: def.name,
      browser: true,
      when: def.when,
      inputSchema,
      outputSchema: null,
      annotations: { ...MCP_DEFAULT_ANNOTATIONS, ...def.annotations },
      fill: {},
      inputJson: toCapabilitySchema(inputSchema),
      outputJson: null,
    },
  };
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
 * @throws {Error} Any invalid name, when, fill, schema, action, welcome or format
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
    for (const action of actions ?? [])
      if (!byName.has(action.name))
        problems.push(`${path}: action "${action.name}" names no capability`);
  };

  for (const cap of byName.values()) {
    const { spec } = cap;
    const at = `capability "${cap.name}"`;
    checkWhen(spec.when, `${at} when`);
    const { properties, required } = objectFields(spec.inputJson);
    for (const [field, property] of Object.entries(properties)) {
      const format = (property as { format?: unknown }).format;
      if (format === 'password')
        problems.push(`${at}: field "${field}" is a password (never in chat: return a link action)`);
      // an undeclared named format would go unchecked on the server: refused (fail-closed)
      else if (typeof format === 'string' && !JSON_SCHEMA_FORMATS.has(format) && !formats.has(format))
        problems.push(`${at}: field "${field}" has format "${format}", not declared in formats`);
    }
    for (const [field, fill] of Object.entries(spec.fill))
      if (typeof fill === 'object' && !facts.has(fill.fact))
        problems.push(`${at}: fill "${field}" names undeclared fact "${fill.fact}"`);
    if (!cap.browser)
      for (const field of required)
        if (!(field in spec.fill) && !isElicitationField(properties[field], formatNames))
          problems.push(`${at}: required field "${field}" cannot be asked in chat (outside the elicitation subset) and has no fill`);
    if (spec.approval && (spec.annotations.readOnlyHint || !(spec.approval.ttlMs > 0)))
      problems.push(`${at}: approval needs a writing capability and a positive ttlMs`);
  }

  if (def.welcome.length === 0 || def.welcome[def.welcome.length - 1]?.when)
    problems.push('welcome: the last variant must have no when (the one every caller gets)');
  def.welcome.forEach((w, i) => {
    checkWhen(w.when, `welcome[${i}] when`);
    checkActions(w.actions, `welcome[${i}]`);
    // W9: one short line, then the buttons. Checked on the text as the app writes it in each
    // language (`list` renders that layer; `{{placeholders}}` count as written)
    for (const [language, texts] of Object.entries(def.messages ?? {}))
      for (const line of texts[w.text]?.split('\n') ?? [])
        if (line.length > AI_LIMITS.WELCOME_TEXT_MAX)
          problems.push(
            `welcome[${i}] "${w.text}" (${language}): a line of ${line.length} characters, at most ${AI_LIMITS.WELCOME_TEXT_MAX}`
          );
  });
  checkWhen(def.typing, 'typing');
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
    facts,
    permissions,
    formats,
  };
}
