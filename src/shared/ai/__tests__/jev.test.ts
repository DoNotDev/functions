import { describe, it, expect } from 'vitest';

import type { JevRequest } from '@donotdev/core/server';

import { callJev, JevError } from '../jev';

const KEY = 'sk-test-secret-key-123';

const REQUEST: JevRequest = {
  model: 'jev-latest',
  state: 'The visitor asks about prices.',
  questions: {
    pricing: { type: 'noul', instructions: 'Is it about pricing?' },
    topic: {
      type: 'choice',
      instructions: 'Which topic?',
      criteria: { price: 'Prices', stock: 'Availability' },
    },
    urgency: {
      type: 'score',
      instructions: 'How urgent?',
      criteria: ['low', 'medium', 'high'],
    },
  },
};

function goodBody(overrides: Record<string, unknown> = {}) {
  return {
    model: 'jev-1.14.0',
    answers: {
      pricing: { type: 'noul', noul: 0.93 },
      topic: {
        type: 'choice',
        choice: 'price',
        confidence: 0.8,
        probabilities: { price: 0.8, stock: 0.2 },
      },
      urgency: {
        type: 'score',
        score: 1.4,
        confidence: 0.6,
        legend: { '0': 'low', '1': 'medium', '2': 'high' },
        probabilities: { '0': 0.1, '1': 0.6, '2': 0.3 },
      },
      ...overrides,
    },
    usage: { input_tokens: 2_000_000, output_tokens: 12 },
  };
}

interface Captured {
  url?: string;
  init?: RequestInit;
}

function fakeFetch(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
  captured: Captured = {}
): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    captured.url = String(url);
    captured.init = init;
    return new Response(
      typeof body === 'string' ? body : JSON.stringify(body),
      {
        status,
        headers,
      }
    );
  }) as typeof fetch;
}

async function rejection(promise: Promise<unknown>): Promise<JevError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(JevError);
    return error as JevError;
  }
  throw new Error('expected callJev to reject');
}

describe('callJev', () => {
  it('returns the validated response and computes the cost', async () => {
    const captured: Captured = {};
    const result = await callJev(REQUEST, {
      apiKey: KEY,
      fetch: fakeFetch(200, goodBody(), {}, captured),
    });

    expect(result.response.model).toBe('jev-1.14.0');
    expect(result.response.answers.pricing).toEqual({
      type: 'noul',
      noul: 0.93,
    });
    // 2_000_000 input tokens * $0.042 / 1M = $0.084, output free
    expect(result.cost).toEqual({
      provider: 'typesafe',
      model: 'jev-1.14.0',
      inputTokens: 2_000_000,
      outputTokens: 12,
      usd: 0.084,
    });
    expect(captured.url).toBe('https://api.typesafe.ai/v1/systemone');
    expect(captured.init?.method).toBe('POST');
    expect(captured.init?.redirect).toBe('error');
    expect(JSON.parse(String(captured.init?.body))).toEqual(REQUEST);
  });

  it('sends the bearer auth header', async () => {
    const captured: Captured = {};
    await callJev(REQUEST, {
      apiKey: KEY,
      fetch: fakeFetch(200, goodBody(), {}, captured),
    });
    const headers = captured.init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${KEY}`);
    expect(headers['TypeSafe-Danger-Zone-Long-Context']).toBeUndefined();
  });

  it('sends the long-context header when asked', async () => {
    const captured: Captured = {};
    await callJev(REQUEST, {
      apiKey: KEY,
      longContext: true,
      fetch: fakeFetch(200, goodBody(), {}, captured),
    });
    const headers = captured.init?.headers as Record<string, string>;
    expect(headers['TypeSafe-Danger-Zone-Long-Context']).toBe('true');
  });

  it('surfaces the 422 detail', async () => {
    const detail = [
      { loc: ['body', 'questions'], msg: 'bad', type: 'value_error' },
    ];
    const error = await rejection(
      callJev(REQUEST, { apiKey: KEY, fetch: fakeFetch(422, { detail }) })
    );
    expect(error.status).toBe(422);
    expect(error.detail).toEqual(detail);
    expect(error.message).toContain('422');
    expect(error.message).toContain('value_error');
  });

  it('parses retry-after on 429', async () => {
    const error = await rejection(
      callJev(REQUEST, {
        apiKey: KEY,
        fetch: fakeFetch(429, { detail: 'slow down' }, { 'retry-after': '7' }),
      })
    );
    expect(error.status).toBe(429);
    expect(error.retryAfterSeconds).toBe(7);
  });

  it('reports a non-JSON error body without crashing', async () => {
    const error = await rejection(
      callJev(REQUEST, { apiKey: KEY, fetch: fakeFetch(529, 'overloaded') })
    );
    expect(error.status).toBe(529);
    expect(error.retryAfterSeconds).toBeNull();
    expect(error.message).toContain('overloaded');
  });

  describe('response validation', () => {
    const run = (body: unknown) =>
      rejection(callJev(REQUEST, { apiKey: KEY, fetch: fakeFetch(200, body) }));

    it('rejects a missing answer', async () => {
      const body = goodBody();
      delete (body.answers as Record<string, unknown>).topic;
      const error = await run(body);
      expect(error.message).toContain('"topic"');
      expect(error.status).toBeNull();
    });

    it('rejects a wrong answer type', async () => {
      const error = await run(
        goodBody({ pricing: { type: 'score', score: 1 } })
      );
      expect(error.message).toContain('"pricing"');
    });

    it('rejects a choice outside the criteria keys', async () => {
      const error = await run(
        goodBody({
          topic: {
            type: 'choice',
            choice: 'refund',
            confidence: 1,
            probabilities: {},
          },
        })
      );
      expect(error.message).toContain('not one of the criteria keys');
    });

    it('rejects an inherited property as choice', async () => {
      const error = await run(
        goodBody({
          topic: {
            type: 'choice',
            choice: 'toString',
            confidence: 1,
            probabilities: {},
          },
        })
      );
      expect(error.message).toContain('not one of the criteria keys');
    });

    it('rejects noul out of range', async () => {
      const error = await run(
        goodBody({ pricing: { type: 'noul', noul: 1.2 } })
      );
      expect(error.message).toContain('noul');
    });

    it('rejects a score out of range', async () => {
      const error = await run(
        goodBody({
          urgency: {
            type: 'score',
            score: 3,
            confidence: 0.5,
            legend: {},
            probabilities: {},
          },
        })
      );
      expect(error.message).toContain('[0, 2]');
    });

    it('rejects missing usage', async () => {
      const body = { ...goodBody(), usage: undefined };
      const error = await run(body);
      expect(error.message).toContain('usage');
    });

    it('rejects a 200 body that is not JSON', async () => {
      const error = await run('<html>');
      expect(error.message).toContain('not JSON');
    });
  });

  describe('endpoint guard', () => {
    const ok = fakeFetch(200, goodBody());

    it('rejects a non-typesafe host', async () => {
      const error = await rejection(
        callJev(REQUEST, {
          apiKey: KEY,
          endpoint: 'https://evil.example.com/v1/systemone',
          fetch: ok,
        })
      );
      expect(error.message).toContain('api.typesafe.ai');
    });

    it('rejects plain http on the official host', async () => {
      await rejection(
        callJev(REQUEST, {
          apiKey: KEY,
          endpoint: 'http://api.typesafe.ai/v1/systemone',
          fetch: ok,
        })
      );
    });

    it('rejects loopback without allowLocal', async () => {
      await rejection(
        callJev(REQUEST, {
          apiKey: KEY,
          endpoint: 'http://127.0.0.1:8080/v1/systemone',
          fetch: ok,
        })
      );
    });

    it('accepts loopback with allowLocal', async () => {
      const captured: Captured = {};
      await callJev(REQUEST, {
        apiKey: KEY,
        endpoint: 'http://127.0.0.1:8080/v1/systemone',
        allowLocal: true,
        fetch: fakeFetch(200, goodBody(), {}, captured),
      });
      expect(captured.url).toBe('http://127.0.0.1:8080/v1/systemone');
    });

    it('rejects a non-loopback host even with allowLocal', async () => {
      await rejection(
        callJev(REQUEST, {
          apiKey: KEY,
          endpoint: 'http://example.com/v1/systemone',
          allowLocal: true,
          fetch: ok,
        })
      );
    });

    it('rejects credentials in the endpoint', async () => {
      await rejection(
        callJev(REQUEST, {
          apiKey: KEY,
          endpoint: 'https://user:pw@api.typesafe.ai/v1/systemone',
          fetch: ok,
        })
      );
    });
  });

  it('never leaks the API key in errors', async () => {
    const echo = {
      detail: `invalid key ${KEY}`,
      authorization: `Bearer ${KEY}`,
    };
    const error = await rejection(
      callJev(REQUEST, { apiKey: KEY, fetch: fakeFetch(401, echo) })
    );
    expect(error.message).not.toContain(KEY);
    expect(JSON.stringify(error.detail)).not.toContain(KEY);

    const raw = await rejection(
      callJev(REQUEST, { apiKey: KEY, fetch: fakeFetch(500, `boom ${KEY}`) })
    );
    expect(raw.message).not.toContain(KEY);
    expect(String(raw.detail)).not.toContain(KEY);

    const transport = await rejection(
      callJev(REQUEST, {
        apiKey: KEY,
        fetch: (async () => {
          throw new Error(`connect failed for ${KEY}`);
        }) as typeof fetch,
      })
    );
    expect(transport.message).not.toContain(KEY);
    expect(transport.status).toBeNull();
  });

  it('rejects a missing API key', async () => {
    await rejection(
      callJev(REQUEST, { apiKey: '', fetch: fakeFetch(200, goodBody()) })
    );
  });

  it('turns a timeout into a JevError', async () => {
    const hanging = ((_url: string | URL | Request, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(init.signal?.reason)
        );
      })) as typeof fetch;
    const error = await rejection(
      callJev(REQUEST, { apiKey: KEY, timeoutMs: 20, fetch: hanging })
    );
    expect(error.message).toContain('timed out after 20ms');
    expect(error.status).toBeNull();
  });
});
