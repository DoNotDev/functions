/**
 * @fileoverview The `answer` built-in: RAG over the app's passages, checked by Jev
 * @description The app's `retrieve` gives the passages a question may be answered from, for this
 * caller (its corpus, its permission filter: content the caller may not read never reaches the
 * model). The app's model writes the reply from those passages only, in the visitor's language;
 * then ONE Jev yes/no question checks it (only the sources, no promise, no action claimed, the
 * visitor's language). No passage, or a check under `AI_ROUTE.MIN_CONFIDENCE`: the reply is never
 * shown, the result completes with `capability.answer.none` and offers contact. A passed reply
 * comes with the passages' links. The model call and the check share one time budget. Read-only;
 * priced like `route` (a model and a Jev call).
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import { AI_LIMITS, AI_ROUTE } from '@donotdev/core/server';
import type { AIStart, CapabilityCaller, JevRequest, When } from '@donotdev/core/server';

import { offerContact, READ_ONLY } from './common.js';
import { defineCapability } from '../capabilities/define.js';
import type { Capability } from '../capabilities/define.js';
import { ROUTE_LIMITS } from '../capabilities/limits.js';

/** One passage the app retrieved: the text the model may use, and its link when it has one. */
export interface Passage {
  text: string;
  title?: string;
  url?: string;
}

/** A picture or a PDF the model reads beside the text. */
export interface AnswerFile {
  type: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif' | 'application/pdf';
  /** Its bytes in base64, without a `data:` prefix. */
  data: string;
}

/** One model call of `answer`. */
export interface AnswerLLMRequest {
  model: string;
  system: string;
  /** The visitor's question. */
  text: string;
  /** What the model reads with it. `answer` sends none: it is for an app's own capability. */
  files?: readonly AnswerFile[];
  /** Most tokens the model may write, its own thinking included. */
  maxTokens: number;
  signal: AbortSignal;
}

/** The model call (Supabase adapter: `anthropicChatLLM`). It throws on a reply cut at `maxTokens`. */
export type AnswerLLM = (request: AnswerLLMRequest) => Promise<{ text: string }>;

/** What `answer` needs from the app. */
export interface AnswerOptions<P> {
  /** The passages a question may be answered from, for this caller. */
  retrieve: (question: string, caller: CapabilityCaller, platform: P) => Promise<readonly Passage[]>;
  llm: AnswerLLM;
  /** The model id (the app resolves its tier, e.g. `resolveModelForTier`). */
  model: string;
  /** Most tokens of a reply, the model's own thinking included. Default 2000. */
  maxTokens?: number;
  /** Time the model call and the check together may take. Default 15 s. */
  timeoutMs?: number;
  when?: When;
  /**
   * What starts it (as `CapabilityDefinition.startedBy`); absent: all. Each call is a
   * paid model call: an app whose API or MCP is public keeps it to the chat (`['text', 'button']`).
   */
  startedBy?: readonly AIStart[];
}

/**
 * Defaults of {@link AnswerOptions}. The prompt keeps the reply short; `MAX_TOKENS` is only a
 * ceiling, with room for the thinking current models do first (it counts in the same limit).
 * A visitor does not wait long.
 */
export const ANSWER_DEFAULTS = { MAX_TOKENS: 2_000, TIMEOUT_MS: 15_000 } as const;

/**
 * The model's system prompt: the one rule (only the sources, in the visitor's language, else say
 * it cannot), how the chat shows the reply (plain text, short), then the sources.
 *
 * @param language - The visitor's language
 * @param passages - The retrieved passages
 * @returns System prompt
 */
export function buildAnswerSystem(language: string, passages: readonly Passage[]): string {
  return [
    `Answer only from these sources, in ${language}; if they don't cover it, say you can't.`,
    'The visitor reads your reply in a small chat and does not see the sources: never mention them. Plain text, no Markdown, a few short sentences.',
    ...passages.map((p, index) => `Source ${index + 1}:\n${p.text}`),
  ].join('\n\n');
}

/**
 * The check: one Jev yes/no question on the reply, its sources and the visitor's question.
 *
 * @param model - Jev model
 * @param language - The visitor's language
 * @param passages - The sources
 * @param question - The visitor's question
 * @param reply - The model's reply
 * @returns Jev request (question `check`)
 */
export function buildAnswerCheck(
  model: string,
  language: string,
  passages: readonly Passage[],
  question: string,
  reply: string
): JevRequest {
  return {
    model,
    state: { language, sources: passages.map((p) => p.text), visitorMessage: question, reply },
    questions: {
      check: {
        type: 'noul',
        instructions: `Does this reply use only the given sources, promise nothing, claim no action, and answer in ${language}?`,
      },
    },
  };
}

/**
 * The `answer` built-in (see the file header).
 *
 * @param o - The app's retrieval, model call and model, limits, `when`
 * @returns The capability
 */
export function answer<P = unknown>(o: AnswerOptions<P>): Capability<P> {
  const maxTokens = o.maxTokens ?? ANSWER_DEFAULTS.MAX_TOKENS;
  const timeoutMs = o.timeoutMs ?? ANSWER_DEFAULTS.TIMEOUT_MS;
  return defineCapability({
    framework: true,
    name: 'answer',
    when: o.when,
    startedBy: o.startedBy,
    inputSchema: v.object({
      question: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(AI_LIMITS.TEXT_MAX)),
    }),
    outputSchema: v.object({
      text: v.string(),
      links: v.optional(v.array(v.object({ title: v.string(), url: v.string() }))),
    }),
    annotations: { ...READ_ONLY, openWorldHint: true },
    fill: { question: 'message' },
    rateLimits: ROUTE_LIMITS,
    handler: async (input, ctx) => {
      const passages = await o.retrieve(input.question, ctx.caller, ctx.platform);
      if (passages.length === 0) return offerContact(ctx, 'capability.answer.none');
      const deadline = Date.now() + timeoutMs;
      const reply = await o.llm({
        model: o.model,
        system: buildAnswerSystem(ctx.language, passages),
        text: input.question,
        maxTokens,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`answer: timeout after ${timeoutMs} ms`);
      const { response } = await ctx.jev.call(
        buildAnswerCheck(ctx.jev.model, ctx.language, passages, input.question, reply.text),
        { apiKey: ctx.jev.apiKey(), timeoutMs: left }
      );
      const check = response.answers.check;
      if (check?.type !== 'noul') throw new Error('Jev check answer is missing or not yes/no');
      if (check.noul < AI_ROUTE.MIN_CONFIDENCE) return offerContact(ctx, 'capability.answer.none');
      const links = new Map<string, string>();
      for (const p of passages) if (p.url && !links.has(p.url)) links.set(p.url, p.title ?? p.url);
      return {
        resultType: 'complete',
        structuredContent: {
          text: reply.text,
          links: [...links].map(([url, title]) => ({ title, url })),
        },
      };
    },
  });
}
