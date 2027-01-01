/**
 * @fileoverview The model call of the `answer` built-in through Anthropic
 * @description `anthropicChatLLM`: Anthropic `messages.create`, the key read per call (a missing
 * secret fails that call, never the cold start), no SDK retry (a retry is a second paid call: the
 * caller decides). A reply cut at the token limit throws: half a sentence is never an answer.
 * Pictures and PDFs go before the text, where the model reads them best.
 *
 * @version 0.1.0
 * @since 0.3.3
 * @author AMBROISE PARK Consulting
 */

import Anthropic from '@anthropic-ai/sdk';

import type { AnswerFile, AnswerLLM } from '../../shared/ai/builtins/answer.js';
import { getEnv } from '../baseFunction.js';

/** Environment variable holding the Anthropic key (server only). */
export const ANTHROPIC_API_KEY_ENV = 'ANTHROPIC_API_KEY';

/**
 * Environment variable of the Anthropic workspace, for a key that is tied to none: Anthropic then
 * wants the workspace on every call. Unset: the key's own workspace.
 */
export const ANTHROPIC_WORKSPACE_ID_ENV = 'ANTHROPIC_WORKSPACE_ID';

const blockOf = ({
  type,
  data,
}: AnswerFile): Anthropic.ImageBlockParam | Anthropic.DocumentBlockParam =>
  type === 'application/pdf'
    ? { type: 'document', source: { type: 'base64', media_type: type, data } }
    : { type: 'image', source: { type: 'base64', media_type: type, data } };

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
  return async ({ model, system, text, files = [], maxTokens, signal }) => {
    if (!client) {
      const workspace = getEnv(ANTHROPIC_WORKSPACE_ID_ENV);
      client = new Anthropic({
        apiKey: apiKey(),
        maxRetries: 0,
        ...(workspace ? { defaultHeaders: { 'anthropic-workspace-id': workspace } } : {}),
      });
    }
    const response = await client.messages.create(
      {
        model,
        max_tokens: maxTokens,
        system,
        messages: [{ role: 'user', content: [...files.map(blockOf), { type: 'text', text }] }],
      },
      { signal }
    );
    if (response.stop_reason === 'max_tokens') {
      throw new Error(`The model reply was cut at ${maxTokens} tokens`);
    }
    const block = response.content.find((part) => part.type === 'text');
    if (!block || block.type !== 'text') throw new Error('No text in the model reply');
    return { text: block.text.trim() };
  };
}
