// packages/functions/src/shared/ai/chatGenerate.ts

/**
 * @fileoverview Chatbot freestyle replies (server)
 * @description A `generate` step's reply: the step is read from a release (never from the
 * request) and rendered like the widget renders tree texts; the app's model (the step's tier)
 * writes the reply from the step's instructions and sources only, in the visitor's language; then
 * ONE Jev yes/no question
 * checks it (only the sources, no promise, no action claimed, the visitor's language). A reply
 * Jev does not pass (under `CHAT_ROUTE.MIN_CONFIDENCE`) comes back `refused`: the bot never shows
 * it. Runtime-agnostic: the model call, the Jev call and the keys are injected; the Supabase
 * handler is `createChatGenerateFunction`.
 *
 * @version 0.1.0
 * @since 0.3.3
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import {
  CHAT_APP_PARAM,
  CHAT_GENERATE,
  CHAT_ROUTE,
  chatReleaseTranslator,
  translateChatText,
} from '@donotdev/core/server';
import type {
  AIModelPrice,
  AITierId,
  ChatGenerateNode,
  ChatGenerateResult,
  ChatRelease,
  JevRequest,
} from '@donotdev/core/server';

import type { ChatRouteJev } from './chatRoute.js';

const text = (max: number) =>
  v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(max));

/**
 * Body of the generate function (`ChatGenerateRequest`): the release (bot, version, language),
 * the step, the visitor's text within `CHAT_ROUTE.TEXT_MAX`. Any other field is dropped.
 */
export const ChatGenerateRequestSchema = v.object({
  bot: v.pipe(v.string(), v.minLength(1)),
  version: v.pipe(v.number(), v.integer(), v.minValue(1)),
  nodeId: v.pipe(v.string(), v.minLength(1)),
  text: text(CHAT_ROUTE.TEXT_MAX),
  language: text(CHAT_GENERATE.LANGUAGE_MAX),
});

/** A generate step rendered for the model, and the visitor's message it answers. */
export interface ChatGeneratePrompt {
  /** The step's instruction lines, rendered. */
  instructions: readonly string[];
  /** The step's sources, rendered. */
  sources: readonly string[];
  tier: AITierId;
  /** The step's `maxTokens`; the function's cap wins over it. */
  maxTokens?: number;
  /** The visitor's typed message. */
  text: string;
  /** The release's language. */
  language: string;
}

/**
 * A release's generate step rendered in the release's language with the widget's renderer
 * (`translateChatText` over `chatReleaseTranslator`, `@donotdev/core`): `{{app}}` the app's name,
 * a text's own params winning over it. No other live value may appear in these texts
 * (`generateParam`).
 *
 * @param release - The release the caller may read
 * @param node - Its `generate` step
 * @param app - The app's name (`{{app}}`)
 * @returns The rendered instructions and sources, the tier and `maxTokens` (async: the release translator loads i18next on call)
 * @throws {Error} A text the release does not have
 */
export async function renderChatGenerateStep(
  release: ChatRelease,
  node: ChatGenerateNode,
  app: string
): Promise<Omit<ChatGeneratePrompt, 'text' | 'language'>> {
  const t = await chatReleaseTranslator(release);
  const params = { [CHAT_APP_PARAM]: app };
  return {
    instructions: node.instructions.map((text) => translateChatText(t, text, params)),
    sources: node.sources.map((key) => translateChatText(t, { key }, params)),
    tier: node.tier,
    ...(node.maxTokens !== undefined ? { maxTokens: node.maxTokens } : {}),
  };
}

/**
 * The model's system prompt: the step's instructions, the one rule (only the sources, in the
 * visitor's language, else say it cannot), then the sources.
 *
 * @param prompt - Rendered step and the visitor's message
 * @returns System prompt
 */
export function buildChatGenerateSystem(prompt: ChatGeneratePrompt): string {
  return [
    ...prompt.instructions,
    `Answer only from these sources, in ${prompt.language}; if they don't cover it, say you can't.`,
    ...prompt.sources.map((source, index) => `Source ${index + 1}:\n${source}`),
  ].join('\n\n');
}

/**
 * The check: one Jev yes/no question on the reply, its sources and the visitor's message.
 *
 * @param model - Jev model (`AIAppConfig.jev.model`)
 * @param prompt - Rendered step and the visitor's message
 * @param reply - The model's reply
 * @returns Jev request (question `check`)
 */
export function buildChatGenerateCheck(
  model: string,
  prompt: ChatGeneratePrompt,
  reply: string
): JevRequest {
  return {
    model,
    state: {
      language: prompt.language,
      sources: prompt.sources,
      visitorMessage: prompt.text,
      reply,
    },
    questions: {
      check: {
        type: 'noul',
        instructions: `Does this reply use only the given sources, promise nothing, claim no action, and answer in ${prompt.language}?`,
      },
    },
  };
}

/** One model call of a generate step. */
export interface ChatGenerateLLMRequest {
  model: string;
  system: string;
  /** The visitor's message. */
  text: string;
  maxTokens: number;
  signal: AbortSignal;
}

/** The model's reply and its token counts. */
export interface ChatGenerateLLMReply {
  text: string;
  inputTokens: number;
  outputTokens: number;
}

/** The model call (the published function: Anthropic `messages.create`). */
export type ChatGenerateLLM = (request: ChatGenerateLLMRequest) => Promise<ChatGenerateLLMReply>;

/** What {@link generateChatReply} runs on, injected. */
export interface ChatGenerateDeps {
  llm: ChatGenerateLLM;
  /** The model of a tier (`resolveModelForTier`). */
  model: (tier: AITierId) => string;
  /** A model's price; throws for a model without one. */
  price: (model: string) => AIModelPrice;
  /** The Jev client, key and model of the check. */
  jev: ChatRouteJev;
  /** Most tokens of a reply: a step's `maxTokens` above it is cut to it. */
  maxTokens: number;
  /** Time the model call and the check together may take, in ms. */
  timeoutMs: number;
}

/**
 * Writes and checks one reply: the model call (within `timeoutMs`), then the Jev check (within
 * what is left). `refused`: Jev's yes under `CHAT_ROUTE.MIN_CONFIDENCE`. The cost carries the
 * model's tokens and both calls' USD.
 *
 * @param deps - Model call, tier models, prices, Jev, limits
 * @param prompt - Rendered step and the visitor's message
 * @returns The reply, whether the check refused it, the cost
 * @throws {Error} A failed or timed-out call, a model without a price, a missing check answer
 */
export async function generateChatReply(
  deps: ChatGenerateDeps,
  prompt: ChatGeneratePrompt
): Promise<ChatGenerateResult> {
  const deadline = Date.now() + deps.timeoutMs;
  const model = deps.model(prompt.tier);
  const price = deps.price(model);
  const reply = await deps.llm({
    model,
    system: buildChatGenerateSystem(prompt),
    text: prompt.text,
    maxTokens: Math.min(prompt.maxTokens ?? deps.maxTokens, deps.maxTokens),
    signal: AbortSignal.timeout(deps.timeoutMs),
  });
  const left = deadline - Date.now();
  if (left <= 0) throw new Error(`${CHAT_GENERATE.FUNCTION}: timeout after ${deps.timeoutMs} ms`);
  const { response, cost } = await deps.jev.call(
    buildChatGenerateCheck(deps.jev.model, prompt, reply.text),
    { apiKey: deps.jev.apiKey(), timeoutMs: left }
  );
  const answer = response.answers.check;
  if (!answer || answer.type !== 'noul') throw new Error('Jev check answer is missing or not yes/no');
  const usd =
    (reply.inputTokens * price.inputUsdPer1M + reply.outputTokens * price.outputUsdPer1M) / 1e6 +
    cost.usd;
  return {
    text: reply.text,
    refused: answer.noul < CHAT_ROUTE.MIN_CONFIDENCE,
    cost: {
      provider: 'anthropic',
      model,
      inputTokens: reply.inputTokens,
      outputTokens: reply.outputTokens,
      usd,
    },
  };
}
