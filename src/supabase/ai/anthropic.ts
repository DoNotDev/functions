// packages/functions/src/supabase/ai/anthropic.ts

/**
 * @fileoverview The model call of the `answer` built-in through Anthropic
 * @description `anthropicChatLLM`: Anthropic `messages.create`, the key read per call (a missing
 * secret fails that call, never the cold start), no SDK retry (a retry is a second paid call: the
 * caller decides).
 *
 * @version 0.1.0
 * @since 0.3.3
 * @author AMBROISE PARK Consulting
 */

import Anthropic from '@anthropic-ai/sdk';

import type { AnswerLLM } from '../../shared/ai/builtins/answer.js';
import { getEnv } from '../baseFunction.js';

/** Environment variable holding the Anthropic key (server only). */
export const ANTHROPIC_API_KEY_ENV = 'ANTHROPIC_API_KEY';

/**
 * The `answer` built-in's model call through Anthropic `messages.create`.
 *
 * @param apiKey - The key, read per call. Default: `ANTHROPIC_API_KEY` from the environment
 * @returns The model call
 *
 * @example
 * ```typescript
 * builtins.answer({ retrieve, llm: anthropicChatLLM(), model: resolveModelForTier(tiers, 'fast', 'ai_answer') });
 * ```
 */
export function anthropicChatLLM(
  apiKey: () => string = () => {
    const key = getEnv(ANTHROPIC_API_KEY_ENV);
    if (!key) throw new Error(`Missing environment variable: ${ANTHROPIC_API_KEY_ENV}`);
    return key;
  }
): AnswerLLM {
  let client: Anthropic | null = null;
  return async ({ model, system, text, maxTokens, signal }) => {
    client ??= new Anthropic({ apiKey: apiKey(), maxRetries: 0 });
    const response = await client.messages.create(
      { model, max_tokens: maxTokens, system, messages: [{ role: 'user', content: text }] },
      { signal }
    );
    const block = response.content.find((part) => part.type === 'text');
    if (!block || block.type !== 'text') throw new Error('No text in the model reply');
    return { text: block.text.trim() };
  };
}
