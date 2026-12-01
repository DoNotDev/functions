import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AIChatRequest, AIRouteConfig } from '@donotdev/core/server';

const generateText = vi.fn();
const providerModel = vi.fn((model: string) => ({ modelId: model }));

vi.mock('ai', () => ({
  generateText,
  streamText: vi.fn(),
  toUIMessageStream: vi.fn(),
  createUIMessageStreamResponse: vi.fn(),
}));
vi.mock('@ai-sdk/anthropic', () => ({
  createAnthropic: () => providerModel,
}));

import { handleAIRequest } from '../createAIRoute';

// Test fixtures: model ids and prices are arbitrary, the framework ships none.
const BASE_CONFIG: AIRouteConfig = {
  provider: 'anthropic',
  model: 'fixture-default',
  allowedModels: ['fixture-alt'],
  cost: {
    pricing: {
      'fixture-default': {
        promptPer1M: 1,
        completionPer1M: 2,
        currency: 'usd',
      },
    },
    markup: 2,
    monthlyBudgetTokens: 0,
    showCostToUsers: false,
    displayCurrency: 'usd',
  },
};

function request(overrides: Partial<AIChatRequest> = {}): AIChatRequest {
  return {
    messages: [{ role: 'user', content: 'hi' }],
    stream: false,
    ...overrides,
  };
}

async function errorOf(res: Response): Promise<string> {
  return ((await res.json()) as { error: string }).error;
}

describe('handleAIRequest model resolution', () => {
  beforeEach(() => {
    process.env.ANTHROPIC_API_KEY = 'test-key';
    generateText.mockReset();
    providerModel.mockClear();
    generateText.mockResolvedValue({
      text: 'ok',
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      finishReason: 'stop',
      toolCalls: [],
    });
  });

  afterEach(() => {
    delete process.env.ANTHROPIC_API_KEY;
  });

  it('refuses a request model that is neither the route model nor allowed', async () => {
    const res = await handleAIRequest(
      request({ model: 'fixture-rogue' }),
      BASE_CONFIG,
      { userId: 'u1' }
    );
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toContain(
      "Model 'fixture-rogue' is not allowed"
    );
    expect(generateText).not.toHaveBeenCalled();
  });

  it('refuses any other request model when allowedModels is absent', async () => {
    const res = await handleAIRequest(
      request({ model: 'fixture-alt' }),
      { ...BASE_CONFIG, allowedModels: undefined },
      { userId: 'u1' }
    );
    expect(res.status).toBe(400);
    expect(generateText).not.toHaveBeenCalled();
  });

  it('refuses a request provider different from the route provider', async () => {
    const res = await handleAIRequest(
      request({ provider: 'openai' }),
      BASE_CONFIG,
      { userId: 'u1' }
    );
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toContain("Provider 'openai'");
    expect(generateText).not.toHaveBeenCalled();
  });

  it('refuses an allowed model without pricing when cost is on, before the provider call', async () => {
    const res = await handleAIRequest(
      request({ model: 'fixture-alt' }),
      BASE_CONFIG,
      { userId: 'u1' }
    );
    expect(res.status).toBe(500);
    const message = await errorOf(res);
    expect(message).toContain("No pricing for model 'fixture-alt'");
    expect(message).toContain('pricing config');
    expect(providerModel).not.toHaveBeenCalled();
    expect(generateText).not.toHaveBeenCalled();
  });

  it('uses the route model when the request has none', async () => {
    const res = await handleAIRequest(request(), BASE_CONFIG, {
      userId: 'u1',
    });
    expect(res.status).toBe(200);
    expect(providerModel).toHaveBeenCalledWith('fixture-default');
  });

  it('accepts an allowed model when cost is off', async () => {
    const res = await handleAIRequest(
      request({ model: 'fixture-alt' }),
      { ...BASE_CONFIG, cost: undefined },
      { userId: 'u1' }
    );
    expect(res.status).toBe(200);
    expect(providerModel).toHaveBeenCalledWith('fixture-alt');
  });
});
