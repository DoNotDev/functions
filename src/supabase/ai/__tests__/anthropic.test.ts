// packages/functions/src/supabase/ai/__tests__/anthropic.test.ts
// The Anthropic reply: the text after the model's thinking; a reply cut at the limit is refused.

import { describe, expect, it, vi } from 'vitest';

const create = vi.hoisted(() => vi.fn());
vi.mock('@anthropic-ai/sdk', () => ({
  default: class {
    messages = { create };
  },
}));

import { anthropicChatLLM } from '../anthropic';

const ask = () =>
  anthropicChatLLM(() => 'key')({
    model: 'claude-test',
    system: 'Answer.',
    text: 'Delivery?',
    maxTokens: 2_000,
    signal: new AbortController().signal,
  });

describe('anthropicChatLLM', () => {
  it('returns the text that follows the thinking', async () => {
    create.mockResolvedValueOnce({
      stop_reason: 'end_turn',
      content: [
        { type: 'thinking', thinking: '' },
        { type: 'text', text: ' Two days. ' },
      ],
    });
    expect(await ask()).toEqual({ text: 'Two days.' });
    expect(create.mock.calls[0]![0]).toMatchObject({ max_tokens: 2_000 });
  });

  it('refuses a reply cut at the token limit', async () => {
    create.mockResolvedValueOnce({ stop_reason: 'max_tokens', content: [{ type: 'text', text: 'It takes. For' }] });
    await expect(ask()).rejects.toThrow('cut at 2000 tokens');
  });
});
