// packages/functions/src/shared/ai/jev.ts

/**
 * @fileoverview Jev (TypeSafe AI) client
 * @description Server-side client for `POST https://api.typesafe.ai/v1/systemone`.
 * One request, one attempt: a retry is a second paid call, so the caller decides.
 * Runtime-agnostic (Deno, Node, Bun): no env access, the caller passes the API key.
 * The response is validated strictly against the request: every question asked must be
 * answered with the asked type and a value inside its range. Docs: https://docs.typesafe.ai.
 *
 * @version 0.1.0
 * @since 0.3.3
 * @author AMBROISE PARK Consulting
 */

import type {
  ChatCost,
  JevAnswer,
  JevQuestion,
  JevRequest,
  JevResponse,
} from '@donotdev/core/server';
import { JEV } from '@donotdev/core/server';

const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 3_600_000;
const MAX_ERROR_CHARS = 1000;
const REDACTED = '[REDACTED]';
const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]', '::1'];

/** Options of {@link callJev}. */
export interface JevCallOptions {
  /** TypeSafe API key. Sent as bearer token, never logged, redacted from every error. */
  apiKey: string;
  /**
   * Endpoint, default `JEV.ENDPOINT`. Only `https://api.typesafe.ai` is accepted or, with
   * `allowLocal`, a loopback http(s) URL (tests, mocks). No credentials, query or fragment.
   */
  endpoint?: string;
  /** Accept a loopback endpoint (tests only). Default false. */
  allowLocal?: boolean;
  /** Send the long-context header (262k tokens instead of 64k per request). Default false. */
  longContext?: boolean;
  /** Request timeout in ms, default 60 000, max 3 600 000. */
  timeoutMs?: number;
  /** Fetch implementation, injectable for tests. Default global `fetch`. */
  fetch?: typeof fetch;
}

/** Result of {@link callJev}. */
export interface JevCallResult {
  /** Validated response: every asked question is answered with the asked type. */
  response: JevResponse;
  /** Provider cost of the call: `input_tokens * JEV.INPUT_USD_PER_1M / 1e6` (output is free). */
  cost: ChatCost;
}

/** Error of a Jev call: HTTP failure, transport failure, timeout or invalid response. */
export class JevError extends Error {
  /** HTTP status, or null when no response was received or the 2xx body was invalid. */
  readonly status: number | null;
  /** Parsed error body (`detail` for 400/422) with the API key redacted, or null. */
  readonly detail: unknown;
  /** Seconds to wait before retrying (429 `retry-after` header), or null. */
  readonly retryAfterSeconds: number | null;

  constructor(
    message: string,
    status: number | null = null,
    detail: unknown = null,
    retryAfterSeconds: number | null = null
  ) {
    super(message);
    this.name = 'JevError';
    this.status = status;
    this.detail = detail;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function redact(value: unknown, key: string, depth = 0): unknown {
  if (depth > 8) return '[truncated]';
  if (typeof value === 'string') return value.split(key).join(REDACTED);
  if (Array.isArray(value)) return value.map((v) => redact(v, key, depth + 1));
  if (isObject(value)) {
    const out: JsonObject = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redact(v, key, depth + 1);
    }
    return out;
  }
  return value;
}

function checkEndpoint(value: string, allowLocal: boolean): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new JevError('Jev endpoint is not a valid URL');
  }
  const official =
    url.protocol === 'https:' && url.hostname === 'api.typesafe.ai';
  const local =
    allowLocal &&
    LOOPBACK_HOSTS.includes(url.hostname) &&
    (url.protocol === 'http:' || url.protocol === 'https:');
  if (!official && !local) {
    throw new JevError(
      'Jev endpoint must be https://api.typesafe.ai (or a loopback URL with allowLocal)'
    );
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new JevError(
      'Jev endpoint must not contain credentials, query or fragment'
    );
  }
  if (official && url.port) {
    throw new JevError('Jev endpoint must not set a port');
  }
  return url.toString();
}

function parseRetryAfter(header: string | null): number | null {
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds);
  const date = Date.parse(header);
  if (Number.isNaN(date)) return null;
  return Math.max(0, Math.ceil((date - Date.now()) / 1000));
}

function invalid(id: string, reason: string): JevError {
  return new JevError(`Jev response invalid: question "${id}" ${reason}`);
}

function validateAnswer(
  id: string,
  question: JevQuestion,
  raw: unknown
): JevAnswer {
  if (!isObject(raw)) throw invalid(id, 'has no answer object');
  if (raw.type !== question.type) {
    throw invalid(
      id,
      `answered with type ${String(raw.type)}, asked ${question.type}`
    );
  }
  if (question.type === 'noul') {
    const noul = raw.noul;
    if (!isFiniteNumber(noul) || noul < 0 || noul > 1) {
      throw invalid(id, 'noul must be a number in [0, 1]');
    }
    return { type: 'noul', noul };
  }
  const { confidence, probabilities } = raw;
  if (!isFiniteNumber(confidence))
    throw invalid(id, 'confidence must be a number');
  if (
    !isObject(probabilities) ||
    !Object.values(probabilities).every(isFiniteNumber)
  ) {
    throw invalid(id, 'probabilities must map to numbers');
  }
  const probs = probabilities as Record<string, number>;
  if (question.type === 'choice') {
    const choice = raw.choice;
    if (
      typeof choice !== 'string' ||
      !Object.hasOwn(question.criteria, choice)
    ) {
      throw invalid(id, 'choice is not one of the criteria keys');
    }
    return { type: 'choice', choice, confidence, probabilities: probs };
  }
  const { score, legend } = raw;
  if (
    !isFiniteNumber(score) ||
    score < 0 ||
    score > question.criteria.length - 1
  ) {
    throw invalid(
      id,
      `score must be a number in [0, ${question.criteria.length - 1}]`
    );
  }
  if (
    !isObject(legend) ||
    !Object.values(legend).every((v) => typeof v === 'string')
  ) {
    throw invalid(id, 'legend must map to strings');
  }
  return {
    type: 'score',
    score,
    confidence,
    legend: legend as Record<string, string>,
    probabilities: probs,
  };
}

function validateResponse(body: unknown, request: JevRequest): JevResponse {
  if (!isObject(body))
    throw new JevError('Jev response invalid: body is not an object');
  const { model, answers, usage } = body;
  if (typeof model !== 'string' || model.length === 0) {
    throw new JevError('Jev response invalid: missing model');
  }
  if (!isObject(answers))
    throw new JevError('Jev response invalid: missing answers');
  if (
    !isObject(usage) ||
    !isFiniteNumber(usage.input_tokens) ||
    !isFiniteNumber(usage.output_tokens) ||
    usage.input_tokens < 0 ||
    usage.output_tokens < 0
  ) {
    throw new JevError('Jev response invalid: missing or invalid usage');
  }
  const validated: Record<string, JevAnswer> = {};
  for (const [id, question] of Object.entries(request.questions)) {
    validated[id] = validateAnswer(id, question, answers[id]);
  }
  return {
    model,
    answers: validated,
    usage: {
      input_tokens: usage.input_tokens,
      output_tokens: usage.output_tokens,
    },
  };
}

/**
 * Ask Jev the questions of `request` about its state. One attempt, no hidden retry: on 429
 * or 529 the caller reads `JevError.retryAfterSeconds` and decides.
 *
 * @param request - Model, state and typed questions
 * @param options - API key, endpoint guard, long context, timeout, injectable fetch
 * @returns The validated response and its provider cost
 * @throws {JevError} Invalid options, transport failure, timeout, non-2xx status
 *   (400, 401, 413, 422, 429, 529...) or a response not matching the questions asked
 */
export async function callJev(
  request: JevRequest,
  options: JevCallOptions
): Promise<JevCallResult> {
  const { apiKey } = options;
  if (typeof apiKey !== 'string' || apiKey.length === 0) {
    throw new JevError('Jev API key is missing');
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > MAX_TIMEOUT_MS
  ) {
    throw new JevError(
      `Jev timeoutMs must be an integer between 1 and ${MAX_TIMEOUT_MS}`
    );
  }
  const url = checkEndpoint(
    options.endpoint ?? JEV.ENDPOINT,
    options.allowLocal ?? false
  );
  const doFetch = options.fetch ?? fetch;

  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
  };
  if (options.longContext) headers[JEV.LONG_CONTEXT_HEADER] = 'true';

  const signal = AbortSignal.timeout(timeoutMs);
  let status: number;
  let retryAfter: number | null;
  let text: string;
  try {
    const res = await doFetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(request),
      signal,
      redirect: 'error',
    });
    status = res.status;
    retryAfter = parseRetryAfter(res.headers.get('retry-after'));
    text = await res.text();
  } catch (error) {
    if (signal.aborted) {
      throw new JevError(`Jev request timed out after ${timeoutMs}ms`);
    }
    const reason = error instanceof Error ? error.message : String(error);
    throw new JevError(
      `Jev transport failure: ${redact(reason, apiKey) as string}`
    );
  }

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }

  if (status < 200 || status > 299) {
    const safe =
      body === null
        ? redact(text.slice(0, MAX_ERROR_CHARS), apiKey)
        : redact(body, apiKey);
    const detail = isObject(safe) && 'detail' in safe ? safe.detail : safe;
    const shown = JSON.stringify(detail) ?? '';
    throw new JevError(
      `Jev HTTP ${status}: ${shown.slice(0, MAX_ERROR_CHARS)}`,
      status,
      detail,
      retryAfter
    );
  }

  if (body === null) {
    throw new JevError('Jev response invalid: body is not JSON');
  }
  const response = validateResponse(body, request);
  return {
    response,
    cost: {
      provider: JEV.PROVIDER,
      model: response.model,
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      usd: (response.usage.input_tokens * JEV.INPUT_USD_PER_1M) / 1_000_000,
    },
  };
}
