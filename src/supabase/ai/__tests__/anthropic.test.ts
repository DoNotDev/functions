import { describe, expect, it, vi } from 'vitest';

const create = vi.hoisted(() => vi.fn());
vi.mock('@anthropic-ai/sdk', () => ({
  default: class {
    messages = { create };
  },
}));

import type { AnswerFile } from '../../../shared/ai/builtins/answer';
import { anthropicChatLLM } from '../anthropic';

const ask = (files?: AnswerFile[]) =>
  anthropicChatLLM(() => 'key')({
    model: 'claude-test',
    system: 'Answer.',
    text: 'Delivery?',
    ...(files ? { files } : {}),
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

  it('sends pictures and PDFs before the text', async () => {
    create.mockClear();
    create.mockResolvedValue({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] });
    await ask([
      { type: 'image/png', data: 'cG5n' },
      { type: 'application/pdf', data: 'cGRm' },
    ]);
    await ask();
    const text = { type: 'text', text: 'Delivery?' };
    expect(create.mock.calls.map(([body]) => body.messages[0].content)).toEqual([
      [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'cG5n' } },
        { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'cGRm' } },
        text,
      ],
      [text],
    ]);
  });
});
