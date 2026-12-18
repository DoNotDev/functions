// packages/functions/src/shared/ai/capabilities/list.ts

/**
 * @fileoverview `ai/list`: what this caller may use now, decided on the server
 * @description The browser never evaluates a `when`. The chatbot store calls `list` on open, after
 * every call and on every user change, and renders what comes back: the conversation context
 * (issued here: a requested context is resumed when it is the caller's and alive, a guest's is
 * adopted by a signed-in caller, anything else gets a new one; « New » (`restart`) gets a new one
 * the visitor acted in), the conversation a signed-in caller continues when the store holds no
 * copy (`resume`: the requested context when they acted in it, else their latest one they acted
 * in, else the one issued, with its last turns as sent), the capabilities the caller may
 * use now in the chat window (`capabilityAllowed` on `chat` or `button`: disabled by the editor,
 * offered on neither, or `when` false: absent; a capability over tables when one of its tables
 * is allowed; an agent, a call with `act`, gets only those offered on `mcp` too, the ones it can
 * call). `list` is the chat's and the generated screens' entry: the rest is reached through MCP,
 * `describe` and OpenAPI. Then the
 * first welcome variant whose `when`
 * holds (its buttons the editor's when overridden: `scriptOf`), whether typing is open (`typing` condition and the session cap), and
 * the framework limits and the app's named formats the store checks for comfort (the server
 * checks them on every call). Texts are rendered here, in the request
 * language, through the text layers. In the admin's test mode (`test`, test.ts) the persona's
 * facts decide every `when`, the served settings may be the draft, « New » marks nothing acted,
 * `resume` is ignored (a test conversation never becomes the tester's own, nor theirs a test),
 * and the result carries its debug line (`_meta.debug`).
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import { AI_ERROR, AI_LIMITS, ERROR_CODES } from '@donotdev/core/server';
import type {
  CallerIdentity,
  CapabilityCard,
  ClientFill,
  ListResult,
} from '@donotdev/core/server';

import { byAgent } from './caller.js';
import type { FactResolver } from './caller.js';
import { CHAT_PLACES, isOffered } from './define.js';
import type { AIRegistry, CapabilityAsks, CapabilitySpec } from './define.js';
import { localizeInputSchema, localizeOutputSchema } from './describe.js';
import {
  aiError,
  AILanguageSchema,
  allowedActions,
  capabilityAllowed,
  capabilityGates,
  ContextIdSchema,
  textsFor,
} from './run.js';
import type { AIResponse, RunDeps } from './run.js';
import { scriptOf } from './script.js';
import { settingsFor } from './stores.js';
import type { AIStores, BotSettings } from './stores.js';
import { AITestSchema, openTest, requestFacts, testDebug, testRefused, testTexts } from './test.js';
import type { Texts } from './translate.js';
import { evaluateWhen, whenFacts } from './when.js';

/**
 * Body of `POST ai/list` (`ListRequest`): the context to resume, or null for a new one; whether
 * the cards carry their output schemas (the capability screens ask, the chat does not); « New »
 * (`restart`); the conversation to continue with its turns (`resume`, signed-in callers).
 */
export const ListRequestSchema = v.object({
  contextId: v.nullable(ContextIdSchema),
  language: AILanguageSchema,
  outputSchemas: v.optional(v.boolean()),
  restart: v.optional(v.boolean()),
  resume: v.optional(v.boolean()),
  test: v.optional(AITestSchema),
});

/** What `list` (and `route`) need: the stores, the adapter's context, the framework texts, the clock. */
export type ListDeps<P> = Pick<RunDeps<P>, 'stores' | 'platform' | 'frameworkTexts' | 'now'>;

/**
 * Whether typing is open for this caller in this context: the AI's `typing` condition holds
 * (fail-closed; absent = open) and the context has routed fewer messages than `sessionCap`;
 * closed by the cap, it says so (`limit`: the widget's typing limit notice).
 *
 * @param ai - The AI registry
 * @param facts - The request's fact resolver
 * @param stores - The AI stores (route count of the context)
 * @param contextId - The conversation context
 * @returns `typing`, and `limit` when the cap closed it
 */
export async function typingOf<P>(
  ai: AIRegistry<P>,
  facts: FactResolver,
  stores: AIStores,
  contextId: string
): Promise<Pick<ListResult, 'typing' | 'limit'>> {
  const { typing, sessionCap } = ai.definition;
  if (typing && !evaluateWhen(typing, await facts.resolve(whenFacts(typing)))) return { typing: false };
  if (sessionCap !== undefined && (await stores.turns.countRoutes(contextId)) >= sessionCap)
    return { typing: false, limit: AI_ERROR.SESSION_CAP };
  return { typing: true };
}

/**
 * A capability as the store and the capability screens see it: title, description, the localized
 * input schema and, when asked (the screens), the output schema of a server capability, hints,
 * the fields the client fills itself (fact fills are the server's and never shown), browser
 * flag and the optional text shown once it is done (`capability.<name>.done`).
 *
 * @param spec - The capability
 * @param texts - The request's texts
 * @param outputSchema - Whether the card carries the output schema (`ListRequest.outputSchemas`)
 * @returns The card
 */
export function capabilityCard<P>(
  spec: CapabilitySpec<P>,
  texts: Texts,
  outputSchema = false
): CapabilityCard {
  const fill: Record<string, ClientFill> = {};
  for (const [field, how] of Object.entries(spec.fill))
    if (typeof how === 'string') fill[field] = how;
  const description = texts.find(`capability.${spec.name}.description`) ?? spec.description;
  const doneText = texts.find(`capability.${spec.name}.done`);
  return {
    name: spec.name,
    title: texts.t(`capability.${spec.name}.title`),
    ...(description ? { description } : {}),
    inputSchema: localizeInputSchema(spec, texts),
    ...(outputSchema && !spec.browser ? { outputSchema: localizeOutputSchema(spec, texts) } : {}),
    annotations: spec.annotations,
    fill,
    ...(spec.browser ? { browser: true as const } : {}),
    ...(spec.form ? { form: true as const } : {}),
    ...(doneText ? { doneText } : {}),
  };
}

/** A card with this caller's questions (`CapabilityDefinition.asks`) laid over its input schema. */
function withAsks(card: CapabilityCard, asks: CapabilityAsks): CapabilityCard {
  const { properties, required } = card.inputSchema as {
    properties: Readonly<Record<string, object>>;
    required: readonly string[];
  };
  return {
    ...card,
    inputSchema: {
      ...card.inputSchema,
      properties: Object.fromEntries(
        Object.entries(properties).map(([field, property]) => [field, { ...property, ...asks.properties[field] }])
      ),
      required: [...new Set([...required, ...asks.required])],
    },
  };
}

/**
 * Answers `POST ai/list` for a caller.
 *
 * @param ai - The AI registry
 * @param body - The JSON body (a `ListRequest`, unchecked)
 * @param identity - The caller
 * @param deps - Stores, the adapter's context, framework texts, clock
 * @returns 200 with the list (with the turns of the conversation to continue when `resume` is
 *   asked by a signed-in caller), or 400 for a malformed body
 */
export async function listFor<P>(
  ai: AIRegistry<P>,
  body: unknown,
  identity: CallerIdentity,
  deps: ListDeps<P>
): Promise<AIResponse<ListResult>> {
  const parsed = v.safeParse(ListRequestSchema, body);
  if (!parsed.success) return aiError(ERROR_CODES.INVALID_ARGUMENT, 'Malformed list request');
  const { stores, platform } = deps;
  const { restart, resume } = parsed.output;
  // only the bot's own HTTP entry lists (MCP has tools/list)
  const opened = await openTest(ai, parsed.output.test, identity, 'http', platform);
  if (testRefused(opened)) return opened;
  const test = opened;
  let contextId = await stores.contexts.open(identity, restart ? null : parsed.output.contextId);
  const now = deps.now ?? (() => new Date());
  if (restart && !test) await stores.contexts.act(contextId, now().toISOString());
  // a guest's conversation is the browser's copy: never read back; a test one never continues
  const sub = resume && !test ? identity.sub : null;
  if (sub !== null) contextId = await stores.contexts.continued(sub, contextId);
  const settings = await settingsFor(stores, ai.definition.bot, test?.draft ?? false);
  const texts = testTexts(
    await textsFor(ai, parsed.output.language, settings, deps.frameworkTexts),
    test
  );
  const facts = requestFacts(ai, identity, platform, test);

  const agent = byAgent('http', identity);
  const capabilities: CapabilityCard[] = [];
  for (const cap of ai.capabilities)
    if ((!agent || isOffered(cap.spec, ['mcp'])) && (await capabilityAllowed(cap, CHAT_PLACES, settings, facts))) {
      const card = capabilityCard(cap.spec, texts, parsed.output.outputSchemas === true);
      capabilities.push(
        cap.spec.asks ? withAsks(card, await cap.spec.asks(facts.caller(), platform, parsed.output.language)) : card
      );
    }

  // defineAI guarantees the last variant has no when: some variant always holds
  const variants = scriptOf(ai, settings).welcome;
  let welcome = variants[variants.length - 1]!;
  for (const variant of variants) {
    const { when } = variant;
    if (!when || evaluateWhen(when, await facts.resolve(whenFacts(when)))) {
      welcome = variant;
      break;
    }
  }

  const served = {
    text: texts.t(welcome.text),
    actions: await allowedActions(ai, welcome.actions ?? [], settings, facts, texts),
  };
  return {
    status: 200,
    body: {
      contextId,
      capabilities,
      welcome: served,
      ...(await typingOf(ai, facts, stores, contextId)),
      ...(sub !== null
        ? { turns: await stores.turns.recent(contextId, AI_LIMITS.CONVERSATION_RESUME_MAX) }
        : {}),
      settings: {
        invalidAnswerLimit: AI_LIMITS.INVALID_ANSWER_LIMIT,
        textMax: AI_LIMITS.TEXT_MAX,
        historyItemsMax: AI_LIMITS.HISTORY_ITEMS_MAX,
        historyTextMax: AI_LIMITS.HISTORY_TEXT_MAX,
        formats: Object.fromEntries(
          Object.entries(ai.definition.formats ?? {}).map(([name, { pattern }]) => [name, pattern])
        ),
      },
      ...(test
        ? {
            _meta: {
              debug: testDebug(test, await capabilityGates(ai, settings, facts), { welcome: welcome.id }),
            },
          }
        : {}),
    },
  };
}
