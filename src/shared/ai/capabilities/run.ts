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
 *   4. disabled by the editor or `when` false: 403 `permission-denied`, never naming the fact;
 *   5. validate the input (fact fills set by the server first): `isError` + issues, NOT saved;
 *   6. idempotency (the framework's, `shared/idempotency`): running 409, same key with another
 *      input 422, completed → the saved response is replayed;
 *   7. the handler, or a task when the tenant's approval mode is manual;
 *   8. a chat call (one naming its context) logs its turn (with the visitor's words, the bot's
 *      reply text and the answer as sent: the conversation a signed-in visitor continues; the
 *      widget's own calls, a rating or History, log none); its result carries the turn's number
 *      in `_meta.seq`;
 *   9. a completed (200) response is saved under the key; a thrown handler (500, or its
 *      `DoNotDevError`'s status: 429 over the typed-text limit) releases the key, so a retry runs
 *      again.
 * Validation and `when` failures happen before the key is taken, so they can be retried with the
 * same key. A completed response is kept max(24 h, the capability's approval expiry). History is
 * model context only: nothing here reads it to decide.
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import { AI_ERROR, AI_LIMITS, ERROR_CODES } from '@donotdev/core/server';
import type {
  Action,
  CallerIdentity,
  CapabilityResult,
  ErrorCode,
  When,
} from '@donotdev/core/server';

import { DoNotDevError, httpError, httpErrorOf } from '../../errorHandling.js';
import type { HttpError } from '../../errorHandling.js';
import { idempotent } from '../../idempotency/index.js';
import { logger } from '../../logger.js';
import { createFactResolver } from './caller.js';
import type { FactResolver } from './caller.js';
import type { AIRegistry, Capability, CapabilityContext } from './define.js';
import { aiLimits } from './limits.js';
import type { AILimits } from './limits.js';
import type { ChatRouteJev } from './route.js';
import { objectFields } from './schema.js';
import type { AIStores, AITask, BotSettings } from './stores.js';
import { openTask } from './tasks.js';
import { AI_TEXT_FALLBACK, createTexts } from './translate.js';
import type { Messages, Texts } from './translate.js';
import { evaluateWhen, UNRESOLVED, whenFacts } from './when.js';

/** One call, as the adapter read it from the request. */
export interface CapabilityRequest {
  name: string;
  /** The JSON body (a `CapabilityCall`, unchecked). */
  body: unknown;
  /** The key: `Idempotency-Key` header, else the body's `idempotencyKey` (MCP: `_meta.idempotencyKey`). */
  idempotencyKey: string | null;
  identity: CallerIdentity;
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
  /** The Jev client (built-ins that match or check text: faq, answer, search). */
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
  ai: AIRegistry<P>,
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

/**
 * Whether a capability may be called now by this caller: not disabled, and its `when` holds
 * (fail-closed). The one gate for calls and for actions offered in results.
 *
 * @param cap - The capability
 * @param settings - The bot's published settings
 * @param facts - The call's fact resolver
 * @returns True when allowed
 */
export async function capabilityAllowed(
  cap: Capability<unknown>,
  settings: BotSettings,
  facts: FactResolver
): Promise<boolean> {
  if (settings.disabled.includes(cap.name)) return false;
  const when: When | undefined = cap.spec.when;
  if (!when) return true;
  return evaluateWhen(when, await facts.resolve(whenFacts(when)));
}

/**
 * The actions the caller may press now, titled: each target capability exists, is not disabled
 * and its `when` holds (the same gate as a call). A title is a text key; absent, the target's
 * title (`capability.<name>.title`). The one resolution for every offered action: welcome,
 * router outcome (the scope buttons of `clarify` / `offtopic` included) and the actions of a result (a FAQ answer's buttons).
 *
 * @param ai - The AI registry
 * @param actions - Configured or returned actions
 * @param settings - The bot's published settings
 * @param facts - The request's fact resolver
 * @param texts - The request's texts
 * @returns The allowed actions, in order, with their titles rendered
 */
export async function allowedActions<P>(
  ai: AIRegistry<P>,
  actions: readonly Action[],
  settings: BotSettings,
  facts: FactResolver,
  texts: Texts
): Promise<Action[]> {
  const allowed: Action[] = [];
  for (const action of actions) {
    const target = ai.get(action.name);
    if (!target || !(await capabilityAllowed(target, settings, facts))) continue;
    allowed.push({
      ...action,
      title: texts.t(action.title ?? `capability.${action.name}.title`),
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
  const { identity } = req;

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

  // 4. disabled / when
  const settings = await stores.settings.published(ai.definition.bot);
  const facts = createFactResolver(ai, identity, platform);
  if (!(await capabilityAllowed(cap, settings, facts)))
    return fail(ERROR_CODES.PERMISSION_DENIED, 'Not allowed');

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

  const value = input.output;
  // outside a chat: a context of its own (tasks and reports name one), never a conversation
  const contextId = call.contextId ?? (await stores.contexts.open(identity, null));
  const handle = async (): Promise<CapabilityResult> => {
    if (settings.approval[cap.name] === 'manual') {
      if (!spec.approval)
        throw new Error(`capability "${cap.name}" is set to manual approval but defines no approval`);
      return openTask(
        stores,
        {
          capability: cap.name,
          contextId,
          requester: identity,
          input: value,
          language: call.language,
          ttlMs: spec.approval.ttlMs,
        },
        now
      );
    }
    const result = await spec.handler!(
      value,
      await handlerContext(ai, deps, settings, identity, facts, {
        contextId,
        key,
        language: call.language,
        history: call.history ?? [],
      })
    );
    return checkResult(ai, cap, result, settings, facts, deps, call.language);
  };

  // 6-9. idempotency around the handler or task, the turn log, the saved response
  const retentionMs = Math.max(AI_LIMITS.IDEMPOTENCY_TTL_MS, spec.approval?.ttlMs ?? 0);
  // a guest has no account: its context (a high-entropy server handle) is its identity
  const sub = identity.sub ?? `guest:${contextId}`;
  const caller = identity.act ? `${sub}#${identity.act.sub}` : sub;
  try {
    return await idempotent<CapabilityResponse>(
      deps.stores.idempotency,
      { caller, operation: cap.name, key, input: value, retentionMs },
      async () => {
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
        // the visitor's words: the field taking the message or the label, else the pressed label
        const said = Object.entries(spec.fill).find(([, fill]) => fill === 'message' || fill === 'label');
        const text = said ? (value as Record<string, unknown>)[said[0]] : call.label;
        const reply = response.status === 200 && response.body.resultType === 'complete' && !('isError' in response.body)
          ? (response.body.structuredContent as { text?: unknown } | undefined)?.text
          : undefined;
        // the turn's seq goes in the result's _meta, so a replay carries it too
        const seq = await stores.turns.append({
          contextId,
          at: now().toISOString(),
          kind: 'call',
          capability: cap.name,
          sub: identity.sub,
          actor: identity.act?.sub ?? null,
          language: call.language,
          status: response.status,
          resultType: response.status === 200 ? response.body.resultType : null,
          code: response.status === 200 ? null : response.body.code,
          text: typeof text === 'string' ? text : null,
          reply: typeof reply === 'string' ? reply : null,
          message: spec.widget ? null : response.body,
        });
        return response.status === 200
          ? { status: 200, body: { ...response.body, _meta: { seq } } }
          : response;
      },
      (response) => response.status === 200
    );
  } catch (error) {
    if (error instanceof DoNotDevError) return httpErrorOf(error);
    throw error;
  }
}

/**
 * What a handler gets for one caller: the texts of the language, the stores, the clock, the Jev
 * client, the caller's held permissions (resolved through the same facts) and the task runner
 * the built-in `approve` uses.
 */
async function handlerContext<P>(
  ai: AIRegistry<P>,
  deps: RunDeps<P>,
  settings: BotSettings,
  identity: CallerIdentity,
  facts: FactResolver,
  call: { contextId: string; key: string | null; language: string; history: CapabilityContext<P>['history'] }
): Promise<CapabilityContext<P>> {
  const now = deps.now ?? (() => new Date());
  return {
    caller: facts.caller(),
    contextId: call.contextId,
    idempotencyKey: call.key,
    language: call.language,
    history: call.history,
    t: (await textsFor(ai, call.language, settings, deps.frameworkTexts)).t,
    stores: deps.stores,
    platform: deps.platform,
    jev: deps.jev,
    now,
    limitTyped: async () => {
      if (!(await deps.spend(ROUTE_OPERATION, aiLimits(ai, 'route'))))
        throw new DoNotDevError('Rate limit exceeded', ERROR_CODES.RATE_LIMIT_EXCEEDED);
    },
    permissions: async () => {
      const held = await facts.resolve(ai.permissions.map((p) => `can:${p}`));
      return ai.permissions.filter((p) => held.get(`can:${p}`) === true);
    },
    runTask: (task) => runTask(ai, deps, settings, task),
  };
}

/**
 * Runs an approved task: the requester's `when` and the editor's switch are checked again (a
 * permission withdrawn since the request denies), the stored input is parsed again, the handler
 * runs as the requester in the task's context and language, the task id as idempotency key.
 */
async function runTask<P>(
  ai: AIRegistry<P>,
  deps: RunDeps<P>,
  settings: BotSettings,
  task: AITask
): Promise<CapabilityResult> {
  const cap = ai.get(task.capability);
  if (!cap?.spec.handler) throw new Error(`task ${task.taskId}: capability "${task.capability}" is not defined`);
  const facts = createFactResolver(ai, task.requester, deps.platform);
  if (!(await capabilityAllowed(cap, settings, facts)))
    return { resultType: 'complete', isError: true, issues: [{ message: 'Not allowed' }] };
  const input = v.safeParse(cap.spec.inputSchema, task.input);
  if (!input.success) throw new Error(`task ${task.taskId}: the stored input no longer fits "${cap.name}"`);
  const result = await cap.spec.handler(
    input.output,
    await handlerContext(ai, deps, settings, task.requester, facts, {
      contextId: task.contextId,
      key: task.taskId,
      language: task.language,
      history: [],
    })
  );
  return checkResult(ai, cap, result, settings, facts, deps, task.language);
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

/**
 * A handler's result as it leaves the server: `structuredContent` must match the output schema
 * (a mismatch is a bug: 500), and offered actions go through `allowedActions` (only capabilities
 * the caller may run now, always titled).
 */
async function checkResult<P>(
  ai: AIRegistry<P>,
  cap: Capability<P>,
  result: CapabilityResult,
  settings: BotSettings,
  facts: FactResolver,
  deps: RunDeps<P>,
  language: string
): Promise<CapabilityResult> {
  if (result.resultType !== 'complete' || 'isError' in result) return result;
  const { outputSchema } = cap.spec;
  if (outputSchema && !v.safeParse(outputSchema, result.structuredContent).success)
    throw new Error(`capability "${cap.name}" returned content outside its outputSchema`);
  if (!result.actions) return result;
  const texts = await textsFor(ai, language, settings, deps.frameworkTexts);
  const actions = await allowedActions(ai, result.actions, settings, facts, texts);
  return { ...result, actions };
}
