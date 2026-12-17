// packages/functions/src/shared/ai/capabilities/run.ts

/**
 * @fileoverview Running one capability call: the server's single door
 * @description Every channel (the chatbot's `ai/<name>` path, the MCP wrapper, OpenAPI clients)
 * goes through `runCapability`, in this order:
 *   1. parse the envelope (unknown capability 404, malformed 400, history capped);
 *   2. the context belongs to the caller and is alive (403 `context-invalid`). A call without one
 *      is made outside a chat conversation (the capability screens): signed-in callers only (a
 *      guest is known by its context alone, 403), it runs in a fresh context and logs no turn;
 *   3. a writing capability (`readOnlyHint: false`) needs an idempotency key (`Idempotency-Key`
 *      header, else the body's `idempotencyKey`; 400 `AI_ERROR.KEY_MISSING` / `KEY_INVALID`);
 *   4. disabled by the editor or `when` false: 403 `permission-denied`, never naming the fact (a
 *      capability over tables: the call's table too, `"<verb>.<table>"` switched off or its `when`
 *      false, checked the same way); a person-only capability called by an agent (`byAgent`):
 *      `isError` with `capability.personOnly.refused`, NOT saved;
 *   5. validate the input (fact fills set by the server first): `isError` + issues, NOT saved;
 *   6. idempotency (the framework's, `shared/idempotency`): running 409, same key with another
 *      input 422, completed → the saved response is replayed;
 *   7. the handler, or a task when the capability's (or the call's table's) approval mode is
 *      manual (`approvalOf`: the editor's setting, else the code's default, else automatic);
 *   8. a chat call (one naming its context) logs its turn under the unit's name (a table's call:
 *      `"<verb>.<table>"`, as the admin's rows count it), with the visitor's words, the bot's
 *      reply text and the answer as sent: the conversation a signed-in visitor continues; the
 *      widget's own calls, a rating or History, log none); its result carries the turn's number
 *      in `_meta.seq`;
 *   9. a completed (200) response is saved under the key; a thrown handler (500, or its
 *      `DoNotDevError`'s status: 429 over the typed-text limit) releases the key, so a retry runs
 *      again.
 * Validation and `when` failures happen before the key is taken, so they can be retried with the
 * same key. A completed response is kept max(24 h, the capability's approval expiry). History is
 * model context only: nothing here reads it to decide.
 * The admin's test mode (`test` in the body, test.ts) is granted or refused right after step 1;
 * granted, steps 2 to 5 run on the persona's facts and the served (draft) settings, a writing
 * capability answers what it would have done instead of step 7 (no handler, task, mail or key:
 * steps 6 and 9 are skipped), and the turn is logged flagged with its debug line in
 * `_meta.debug` (a call outside a conversation logs no turn, so carries none).
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import { AI_ERROR, AI_LIMITS, AICardActionSchema, ERROR_CODES } from '@donotdev/core/server';
import type {
  Action,
  AITestDebug,
  CallerIdentity,
  CapabilityResult,
  ErrorCode,
  When,
} from '@donotdev/core/server';

import { DoNotDevError, httpError, httpErrorOf } from '../../errorHandling.js';
import type { HttpError } from '../../errorHandling.js';
import { idempotent } from '../../idempotency/index.js';
import { logger } from '../../logger.js';
import { byAgent, createFactResolver } from './caller.js';
import type { FactResolver } from './caller.js';
import { capabilityUnits, tableOf } from './define.js';
import type {
  AIAdminContext,
  AIChannel,
  AIRegistry,
  AIView,
  Capability,
  CapabilityContext,
  CapabilityUnit,
} from './define.js';
import { requestUploads, takeUploads } from './files.js';
import type { FileCall } from './files.js';
import { aiLimits } from './limits.js';
import type { AILimits } from './limits.js';
import type { ChatRouteJev } from './route.js';
import { objectFields } from './schema.js';
import { settingsFor } from './stores.js';
import type { AIStores, AITask, ApprovalMode, ApprovalSource, BotSettings } from './stores.js';
import { openTask } from './tasks.js';
import { AITestSchema, isTester, openTest, requestFacts, testDebug, testRefused, testTexts } from './test.js';
import { AI_TEXT_FALLBACK, createTexts } from './translate.js';
import type { Messages, Texts } from './translate.js';
import { describeWhen, evaluateWhen, UNRESOLVED, whenFacts } from './when.js';

/** One call, as the adapter read it from the request. */
export interface CapabilityRequest {
  name: string;
  /** The JSON body (a `CapabilityCall`, unchecked). */
  body: unknown;
  /** The key: `Idempotency-Key` header, else the body's `idempotencyKey` (MCP: `_meta.idempotencyKey`). */
  idempotencyKey: string | null;
  identity: CallerIdentity;
  /** The entry the call came through (`dispatchAI`: `http`; `handleMcp`: `mcp`). */
  channel: AIChannel;
}

/**
 * What an `ai` endpoint answers: its body (200) or an error `{ error, code }` with its status
 * (`ERROR_CODES`, `AI_ERROR` for idempotency). The adapter writes it as is.
 */
export type AIResponse<T> = { status: 200; body: T } | HttpError;

/** What the adapter answers for a capability call: a result (200) or an error with its status and code. */
export type CapabilityResponse = AIResponse<CapabilityResult>;

/** What a run needs besides the registry and the request. */
export interface RunDeps<P> {
  stores: AIStores;
  platform: P;
  /** The framework's `capability.*` texts of a language, flat (the first text layer). */
  frameworkTexts: (language: string) => Messages | undefined;
  /** The Jev client (built-ins that match or check text: faq, answer; the entity verb search). */
  jev: ChatRouteJev;
  /**
   * Counts one hit of `operation` for this caller on the adapter's rate limiter (the account,
   * else the client IP; an agent: its user); false over the caller's limit.
   */
  spend: (operation: string, limits: AILimits) => Promise<boolean>;
  now?: () => Date;
}

/** The `route` endpoint's rate-limit counter (`ai-<name>`, dispatch.ts): typed texts share it. */
const ROUTE_OPERATION = 'ai-route';

/** BCP 47-ish language tag (`fr`, `fr-CA`, `zh-Hans`). */
const LANGUAGE = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;

/** A request language (BCP 47-ish): every `ai` body carries one, texts are rendered in it. */
export const AILanguageSchema = v.pipe(v.string(), v.regex(LANGUAGE));

/** A context id as clients echo it (issued by `list`; checked against the caller by the store). */
export const ContextIdSchema = v.pipe(v.string(), v.minLength(1), v.maxLength(128));

/**
 * The body of `POST ai/<capability>` (`CapabilityCall`), history capped. `contextId`: the chat
 * conversation the call is a turn of; absent outside a conversation (no turn logged).
 */
export const CapabilityCallSchema = v.object({
  contextId: v.optional(ContextIdSchema),
  language: AILanguageSchema,
  arguments: v.record(v.string(), v.unknown()),
  history: v.optional(
    v.pipe(
      v.array(
        v.object({
          role: v.picklist(['user', 'assistant']),
          text: v.pipe(v.string(), v.maxLength(AI_LIMITS.HISTORY_TEXT_MAX)),
        })
      ),
      v.maxLength(AI_LIMITS.HISTORY_ITEMS_MAX)
    )
  ),
  label: v.optional(v.pipe(v.string(), v.maxLength(AI_LIMITS.TEXT_MAX))),
  test: v.optional(AITestSchema),
  /** The `upload_required` answer's state, sent back with the same call once the files are uploaded (`files.ts`). */
  requestState: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(AI_LIMITS.REQUEST_STATE_MAX))),
});

/**
 * An error response of any `ai` endpoint: the code's status (`httpError`). Messages are
 * caller-safe: never a fact, never internals.
 *
 * @param code - Error code
 * @param error - Caller-safe message
 * @param reason - A more precise code for the body (`AI_ERROR`)
 * @returns The error response
 */
export function aiError(code: ErrorCode, error: string, reason?: string): HttpError {
  return httpError(code, error, reason);
}

const fail = aiError;

/**
 * The texts of one request: framework `capability.*` texts, then the app's `messages`, then the
 * editor's published overrides (last wins), in the request language with `en` last.
 *
 * @param ai - The AI registry
 * @param language - The request language
 * @param settings - The bot's published settings (overrides)
 * @param frameworkTexts - The framework texts loader of the adapter
 * @returns The request's texts
 */
export function textsFor<P>(
  ai: AIView<P>,
  language: string,
  settings: BotSettings,
  frameworkTexts: RunDeps<P>['frameworkTexts']
): Promise<Texts> {
  return createTexts(language, AI_TEXT_FALLBACK, {
    framework: frameworkTexts,
    app: ai.definition.messages,
    overrides: settings.texts,
  });
}

function issuePath(issue: v.BaseIssue<unknown>): string | undefined {
  const keys = issue.path?.map((item) => String(item.key));
  return keys && keys.length > 0 ? keys.join('.') : undefined;
}

async function holds(when: When | undefined, facts: FactResolver): Promise<boolean> {
  return !when || evaluateWhen(when, await facts.resolve(whenFacts(when)));
}

/**
 * Whether one unit (a capability, or a capability on one table) may be used now: the capability
 * and the unit not switched off, the capability's `when` and the unit's hold (fail-closed).
 *
 * @param unit - The unit ({@link capabilityUnits})
 * @param settings - The served settings
 * @param facts - The call's fact resolver
 * @returns True when allowed
 */
export async function unitAllowed(
  unit: CapabilityUnit<unknown>,
  settings: BotSettings,
  facts: FactResolver
): Promise<boolean> {
  const { cap } = unit;
  if (settings.disabled.includes(cap.name) || settings.disabled.includes(unit.name)) return false;
  return (await holds(cap.spec.when, facts)) && (await holds(unit.when, facts));
}

/**
 * Whether a capability may be called now by this caller: not disabled, and its `when` holds
 * (fail-closed); a capability over tables on `table` when given (that table's unit,
 * {@link unitAllowed}), else on at least one of its tables. The one gate for calls and for
 * actions offered in results. It holds for every channel alike, so it never reads `api`: the
 * chat's entry points (`list`, `route`, {@link allowedActions}) leave API-only capabilities out
 * themselves.
 *
 * @param cap - The capability
 * @param settings - The bot's published settings
 * @param facts - The call's fact resolver
 * @param table - The call's table (a capability over tables), when it names one of them
 * @returns True when allowed
 */
export async function capabilityAllowed(
  cap: Capability<unknown>,
  settings: BotSettings,
  facts: FactResolver,
  table?: string
): Promise<boolean> {
  for (const unit of capabilityUnits(cap))
    if ((table === undefined || unit.table === table) && (await unitAllowed(unit, settings, facts))) return true;
  return false;
}

/**
 * Each unit's gate for one request's facts and settings (the test mode's debug line): its
 * `when` as a formula (a table's: the table's), whether the settings turn it off, and
 * {@link unitAllowed}'s answer.
 *
 * @param ai - The AI registry
 * @param settings - The served settings
 * @param facts - The request's fact resolver
 * @returns One gate per unit ({@link capabilityUnits}), in the definition's order
 */
export async function capabilityGates<P>(
  ai: AIRegistry<P>,
  settings: BotSettings,
  facts: FactResolver
): Promise<AITestDebug['capabilities']> {
  const gates: AITestDebug['capabilities'][number][] = [];
  for (const cap of ai.capabilities)
    for (const unit of capabilityUnits(cap)) {
      const when = unit.table === null ? cap.spec.when : unit.when;
      gates.push({
        name: unit.name,
        when: when ? describeWhen(when) : null,
        disabled: settings.disabled.includes(cap.name) || settings.disabled.includes(unit.name),
        allowed: await unitAllowed(unit, settings, facts),
      });
    }
  return gates;
}

/**
 * A unit's approval mode under `settings`: the editor's (`BotSettings.approval`, by the unit's
 * name) when set, else the code's (`approval.default`; a table's own), else automatic; and where
 * it comes from. The one rule `runCapability` and the admin function's `botCapabilities` and
 * approval checks read.
 *
 * @param unit - The unit (a capability, or a capability on one table: {@link capabilityUnits})
 * @param settings - The settings (served, draft or published)
 * @returns The mode and its source
 */
export function approvalOf(
  unit: Pick<CapabilityUnit<unknown>, 'name' | 'approval'>,
  settings: BotSettings
): { mode: ApprovalMode; source: ApprovalSource } {
  const set = Object.hasOwn(settings.approval, unit.name) ? settings.approval[unit.name] : undefined;
  return set ? { mode: set, source: 'editor' } : { mode: unit.approval?.default ?? 'auto', source: 'code' };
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

/**
 * The actions the caller may press now, titled: each target capability exists, is not API-only
 * (`api`: a button is the chat's) and not disabled, and its `when` holds (the same gate as a
 * call); a capability over tables on the button's table (`arguments.table`), which the chat
 * offers (`chat`). A title is a text key; absent, the target's title (`capability.<name>.title`;
 * on a table `capability.<name>.<table>.title`). The one resolution for every offered action:
 * welcome, router outcome (the scope buttons of `offtopic` / `gibberish` included) and the
 * actions of a result (a FAQ answer's buttons).
 *
 * @param ai - The AI registry
 * @param actions - Configured or returned actions
 * @param settings - The bot's published settings
 * @param facts - The request's fact resolver
 * @param texts - The request's texts
 * @returns The allowed actions, in order, with their titles rendered
 */
export async function allowedActions<P, A extends Action>(
  ai: AIRegistry<P>,
  actions: readonly A[],
  settings: BotSettings,
  facts: FactResolver,
  texts: Texts
): Promise<A[]> {
  const allowed: A[] = [];
  for (const action of actions) {
    const target = ai.get(action.name);
    if (!target || target.api) continue;
    const unit = unitOf(target, action.arguments);
    if (!unit || (unit.table !== null && !target.spec.tables![unit.table]!.chat)) continue;
    if (!(await unitAllowed(unit, settings, facts))) continue;
    allowed.push({
      ...action,
      title: texts.t(action.title ?? `capability.${unit.name}.title`),
    });
  }
  return allowed;
}

/**
 * Runs one capability call through the nine steps (see the file header).
 *
 * @param ai - The AI registry
 * @param req - The call
 * @param deps - Stores, the adapter's context, framework texts, clock
 * @returns The response to send (status + body)
 */
export async function runCapability<P>(
  ai: AIRegistry<P>,
  req: CapabilityRequest,
  deps: RunDeps<P>
): Promise<CapabilityResponse> {
  const now = deps.now ?? (() => new Date());
  const { stores, platform } = deps;
  const { identity, channel } = req;

  // 1. envelope
  const cap = ai.get(req.name);
  if (!cap?.spec.handler) return fail(ERROR_CODES.NOT_FOUND, 'Unknown capability');
  const { spec } = cap;
  const parsed = v.safeParse(CapabilityCallSchema, req.body);
  if (!parsed.success) {
    const where = parsed.issues.map((i) => issuePath(i) ?? 'body').join(', ');
    return fail(ERROR_CODES.INVALID_ARGUMENT, `Malformed call (${where})`);
  }
  const call = parsed.output;

  // the test mode: granted or refused before anything else (test.ts)
  const opened = await openTest(ai, call.test, identity, channel, platform);
  if (testRefused(opened)) return opened;
  const test = opened;

  // 2. context: a chat turn's is the caller's; outside a chat, signed-in callers only (a guest
  // is known by its context alone: its tasks and idempotency keys hang on it)
  const chat = call.contextId !== undefined;
  if (chat ? !(await stores.contexts.check(call.contextId!, identity)) : identity.sub === null)
    return fail(ERROR_CODES.PERMISSION_DENIED, 'Conversation context is invalid or expired');

  // 3. key
  const writing = !spec.annotations.readOnlyHint;
  const key = writing ? req.idempotencyKey : null;
  if (writing && !key)
    return fail(ERROR_CODES.INVALID_ARGUMENT, 'Idempotency-Key required', AI_ERROR.KEY_MISSING);

  // 4. disabled / when (in test: the persona's facts, the served settings)
  const settings = await settingsFor(stores, ai.definition.bot, test?.draft ?? false);
  const facts = requestFacts(ai, identity, platform, test);
  // a capability over tables: the call's table (an unknown one fails the input validation below)
  if (!(await capabilityAllowed(cap, settings, facts, tableOf(cap, call.arguments))))
    return fail(ERROR_CODES.PERMISSION_DENIED, 'Not allowed');
  const texts = async () =>
    testTexts(await textsFor(ai, call.language, settings, deps.frameworkTexts), test);
  // only a person settles an approval: an agent never reaches the handler
  if (spec.personOnly && byAgent(channel, identity))
    return {
      status: 200,
      body: {
        resultType: 'complete',
        isError: true,
        issues: [{ message: (await texts()).t('capability.personOnly.refused') }],
      },
    };

  // 5. input: fact fills are the server's, whatever the client sent
  const factFills = Object.entries(spec.fill).flatMap(([field, fill]) =>
    typeof fill === 'object' ? [[field, fill.fact] as const] : []
  );
  const resolved = await facts.resolve(factFills.map(([, fact]) => fact));
  const args: Record<string, unknown> = { ...call.arguments };
  for (const [field, fact] of factFills) {
    const value = resolved.get(fact);
    if (value === undefined || value === UNRESOLVED)
      return fail(ERROR_CODES.PERMISSION_DENIED, 'Not allowed');
    args[field] = value;
  }
  const input = v.safeParse(spec.inputSchema, args);
  const issues = input.success
    ? formatIssues(ai, spec.inputJson, input.output)
    : input.issues.map((i) => ({ path: issuePath(i), message: i.message }));
  if (!input.success || issues.length > 0)
    return { status: 200, body: { resultType: 'complete', isError: true, issues } };

  // 6. files (`files.ts`): uploaded first, then the handler gets them as stored; nothing in a
  // test write (no handler runs)
  let value: unknown = input.output;
  if (spec.files && !(test && writing)) {
    const files: FileCall = {
      capability: cap.name,
      folder: spec.files.folder,
      fields: spec.files.fields,
      sub: identity.sub,
      input: input.output as Record<string, unknown>,
      files: stores.files,
      now: now(),
      fail,
    };
    const taken = call.requestState === undefined ? await requestUploads(files) : await takeUploads(files, call.requestState);
    if (taken !== null && 'status' in taken) return taken;
    if (taken !== null && 'resultType' in taken) return { status: 200, body: taken };
    if (taken !== null && 'missing' in taken) {
      const message = (await texts()).t('capability.files.failed');
      const issues = taken.missing.map((path) => ({ path, message }));
      return { status: 200, body: { resultType: 'complete', isError: true, issues } };
    }
    if (taken !== null) value = taken.input;
  }
  // the input validated: a capability over tables names one of its tables
  const unit = unitOf(cap, value as Record<string, unknown>)!;
  // outside a chat: a context of its own (tasks and reports name one), never a conversation
  const contextId = call.contextId ?? (await stores.contexts.open(identity, null));
  /** What the call returned (test debug): the checked result; null when nothing ran. */
  let output: CapabilityResult | null = null;
  const handle = async (): Promise<CapabilityResult> => {
    // a write never runs in test: no handler, task, mail or key; it says what it would have done
    if (test && writing) {
      const t = await texts();
      return {
        resultType: 'complete',
        structuredContent: {
          text: t.t('capability.testMode.blocked', { name: t.t(`capability.${cap.name}.title`) }),
        },
      };
    }
    if (approvalOf(unit, settings).mode === 'manual') {
      if (!unit.approval)
        throw new Error(`capability "${unit.name}" is set to manual approval but defines no approval`);
      return openTask(
        stores,
        {
          capability: cap.name,
          contextId,
          requester: identity,
          input: value,
          language: call.language,
          ttlMs: unit.approval.ttlMs,
        },
        now
      );
    }
    const t = await texts();
    const result = await spec.handler!(
      value,
      await handlerContext(ai, deps, settings, t, identity, channel, facts, {
        contextId,
        key,
        language: call.language,
        history: call.history ?? [],
      })
    );
    output = await checkResult(ai, cap, result, settings, facts, t);
    return output;
  };

  /** The handler or task, then the turn log (steps 7 and 8). */
  const respond = async (): Promise<CapabilityResponse> => {
    let response: CapabilityResponse;
    try {
      response = { status: 200, body: await handle() };
    } catch (error) {
      if (error instanceof DoNotDevError) response = httpErrorOf(error);
      else {
        await logger.error(`[ai] capability "${cap.name}" failed`, { error });
        response = fail(ERROR_CODES.INTERNAL, 'Internal error');
      }
    }
    if (!chat) return response;
    // the visitor's words: the field taking the message or the label when it holds them, else the
    // pressed label (a button to a capability that also takes typed text: faq's `question` is empty)
    const said = Object.entries(spec.fill).find(([, fill]) => fill === 'message' || fill === 'label');
    const text = (said ? (value as Record<string, unknown>)[said[0]] : undefined) ?? call.label;
    const reply = response.status === 200 && response.body.resultType === 'complete' && !('isError' in response.body)
      ? (response.body.structuredContent as { text?: unknown } | undefined)?.text
      : undefined;
    // the turn's seq goes in the result's _meta, so a replay carries it too
    const seq = await stores.turns.append({
      contextId,
      at: now().toISOString(),
      kind: 'call',
      capability: unit.name,
      sub: identity.sub,
      actor: identity.act?.sub ?? null,
      language: call.language,
      status: response.status,
      resultType: response.status === 200 ? response.body.resultType : null,
      code: response.status === 200 ? null : response.body.code,
      text: typeof text === 'string' ? text : null,
      reply: typeof reply === 'string' ? reply : null,
      message: spec.widget ? null : response.body,
      ...(test ? { test: true as const } : {}),
    });
    if (response.status !== 200) return response;
    if (!test) return { status: 200, body: { ...response.body, _meta: { seq } } };
    const debug = testDebug(test, await capabilityGates(ai, settings, facts), {
      call: { name: cap.name, input: value, output, blocked: writing },
    });
    return { status: 200, body: { ...response.body, _meta: { seq, debug } } };
  };

  try {
    // in test nothing is kept: a write never ran, so no key is taken nor saved
    if (test) return await respond();
    // 6-9. idempotency around the handler or task, the turn log, the saved response
    const retentionMs = Math.max(AI_LIMITS.IDEMPOTENCY_TTL_MS, unit.approval?.ttlMs ?? 0);
    // a guest has no account: its context (a high-entropy server handle) is its identity
    const sub = identity.sub ?? `guest:${contextId}`;
    const caller = identity.act ? `${sub}#${identity.act.sub}` : sub;
    return await idempotent<CapabilityResponse>(
      deps.stores.idempotency,
      { caller, operation: cap.name, key, input: value, retentionMs },
      respond,
      (response) => response.status === 200
    );
  } catch (error) {
    if (error instanceof DoNotDevError) return httpErrorOf(error);
    throw error;
  }
}

/**
 * What every handler and every admin operation gets for one caller ({@link AIAdminContext}): the
 * entry it came through, the texts of the language, the app's AI and the framework texts (what
 * the admin views show), the stores, the clock, whether the caller is a tester (its own facts,
 * `isTester`) and the task runner the admin function's `approve` uses.
 *
 * @param ai - The AI registry
 * @param deps - Stores, the adapter's context, framework texts, Jev, counters, clock
 * @param settings - The settings served to this call (an approved task runs under them)
 * @param texts - The request's texts
 * @param identity - The caller
 * @param channel - The entry the call came through
 * @param facts - The caller's fact resolver
 * @param language - The request language
 * @returns The caller's context
 */
export function callerContext<P>(
  ai: AIRegistry<P>,
  deps: RunDeps<P>,
  settings: BotSettings,
  texts: Texts,
  identity: CallerIdentity,
  channel: AIChannel,
  facts: FactResolver,
  language: string
): AIAdminContext<P> {
  return {
    caller: facts.caller(),
    channel,
    language,
    t: texts.t,
    find: texts.find,
    ai,
    frameworkTexts: deps.frameworkTexts,
    stores: deps.stores,
    platform: deps.platform,
    now: deps.now ?? (() => new Date()),
    canTest: () => isTester(ai, identity, channel, deps.platform),
    runTask: (task) => runTask(ai, deps, settings, channel, task),
  };
}

/**
 * What a handler gets for one call: its caller's context ({@link callerContext}), the call's
 * conversation, key and history, the Jev client, the typed-text budget and the caller's held
 * permissions (resolved through the same facts).
 */
async function handlerContext<P>(
  ai: AIRegistry<P>,
  deps: RunDeps<P>,
  settings: BotSettings,
  texts: Texts,
  identity: CallerIdentity,
  channel: AIChannel,
  facts: FactResolver,
  call: { contextId: string; key: string | null; language: string; history: CapabilityContext<P>['history'] }
): Promise<CapabilityContext<P>> {
  return {
    ...callerContext(ai, deps, settings, texts, identity, channel, facts, call.language),
    contextId: call.contextId,
    idempotencyKey: call.key,
    history: call.history,
    jev: deps.jev,
    limitTyped: async () => {
      if (!(await deps.spend(ROUTE_OPERATION, aiLimits(ai, 'route'))))
        throw new DoNotDevError('Rate limit exceeded', ERROR_CODES.RATE_LIMIT_EXCEEDED);
    },
    permissions: async () => {
      const held = await facts.resolve(ai.permissions.map((p) => `can:${p}`));
      return ai.permissions.filter((p) => held.get(`can:${p}`) === true);
    },
  };
}

/**
 * Runs an approved task: the requester's `when` and the editor's switch are checked again (a
 * permission withdrawn since the request denies), the stored input is parsed again, the handler
 * runs as the requester in the task's context and language, the task id as idempotency key, on
 * the approver's channel.
 */
async function runTask<P>(
  ai: AIRegistry<P>,
  deps: RunDeps<P>,
  settings: BotSettings,
  channel: AIChannel,
  task: AITask
): Promise<CapabilityResult> {
  const cap = ai.get(task.capability);
  if (!cap?.spec.handler) throw new Error(`task ${task.taskId}: capability "${task.capability}" is not defined`);
  const facts = createFactResolver(ai, task.requester, deps.platform);
  if (!(await capabilityAllowed(cap, settings, facts, tableOf(cap, task.input as Record<string, unknown>))))
    return { resultType: 'complete', isError: true, issues: [{ message: 'Not allowed' }] };
  const input = v.safeParse(cap.spec.inputSchema, task.input);
  if (!input.success) throw new Error(`task ${task.taskId}: the stored input no longer fits "${cap.name}"`);
  const texts = await textsFor(ai, task.language, settings, deps.frameworkTexts);
  const result = await cap.spec.handler(
    input.output,
    await handlerContext(ai, deps, settings, texts, task.requester, channel, facts, {
      contextId: task.contextId,
      key: task.taskId,
      language: task.language,
      history: [],
    })
  );
  return checkResult(ai, cap, result, settings, facts, texts);
}

/** The app's named formats are checked on the server too: the client's check is comfort only. */
function formatIssues<P>(
  ai: AIRegistry<P>,
  inputJson: Readonly<Record<string, unknown>>,
  input: Readonly<Record<string, unknown>>
): { path: string; message: string }[] {
  const { properties } = objectFields(inputJson);
  const issues: { path: string; message: string }[] = [];
  for (const [field, property] of Object.entries(properties)) {
    const format = (property as { format?: unknown }).format;
    const pattern = typeof format === 'string' ? ai.formats.get(format) : undefined;
    const value = input[field];
    if (pattern && typeof value === 'string' && !pattern.test(value))
      issues.push({ path: field, message: `Invalid ${format}` });
  }
  return issues;
}

/** A content whose cards carry buttons (`ChatContent.cards.actions`). */
const CardsWithActions = v.looseObject({
  cards: v.looseObject({ actions: v.array(AICardActionSchema) }),
});

/**
 * A handler's result as it leaves the server: `structuredContent` must match the output schema
 * (a mismatch is a bug: 500), and offered actions, its cards' buttons (`cards.actions`)
 * included, go through `allowedActions` (only capabilities the caller may run now, always titled).
 */
async function checkResult<P>(
  ai: AIRegistry<P>,
  cap: Capability<P>,
  result: CapabilityResult,
  settings: BotSettings,
  facts: FactResolver,
  texts: Texts
): Promise<CapabilityResult> {
  if (result.resultType !== 'complete' || 'isError' in result) return result;
  const { outputSchema } = cap.spec;
  if (outputSchema && !v.safeParse(outputSchema, result.structuredContent).success)
    throw new Error(`capability "${cap.name}" returned content outside its outputSchema`);
  // a chat answer's cards' buttons (`cards.actions`) are offered actions like the result's own
  const carded = v.safeParse(CardsWithActions, result.structuredContent);
  const actions = result.actions ? await allowedActions(ai, result.actions, settings, facts, texts) : undefined;
  return {
    ...result,
    ...(carded.success
      ? {
          structuredContent: {
            ...carded.output,
            cards: {
              ...carded.output.cards,
              actions: await allowedActions(ai, carded.output.cards.actions, settings, facts, texts),
            },
          },
        }
      : {}),
    ...(actions ? { actions } : {}),
  };
}
