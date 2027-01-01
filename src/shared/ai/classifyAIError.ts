/**
 * @fileoverview AI Error Classifier
 * @description Classifies Anthropic API errors into actionable categories
 * for structured error responses in edge functions.
 *
 * @version 0.1.0
 * @since 0.6.0
 * @author AMBROISE PARK Consulting
 */

/** Actionable error category for AI provider failures. */
export type AIErrorCode =
  | 'rate_limited'
  | 'overloaded'
  | 'auth_error'
  | 'credits_exhausted'
  | 'network'
  | 'internal';

/** Result of classifying an AI provider error with retry and severity metadata. */
export interface ClassifiedAIError {
  code: AIErrorCode;
  retryable: boolean;
  retryAfterMs?: number;
  severity: 'transient' | 'critical';
}

/**
 * Classify an error from an Anthropic API call into an actionable category.
 *
 * | HTTP/Error       | Category           | Retryable | Severity   |
 * |------------------|--------------------|-----------|------------|
 * | 429              | rate_limited       | yes       | transient  |
 * | 529 / 503        | overloaded         | yes       | transient  |
 * | 401              | auth_error         | no        | critical   |
 * | 402 / credits    | credits_exhausted  | no        | critical   |
 * | Network/timeout  | network            | yes       | transient  |
 * | Other 5xx        | internal           | no        | critical   |
 */
export function classifyAIError(err: unknown): ClassifiedAIError {
  const status = extractStatus(err);
  const message = extractMessage(err);

  if (status === 429) {
    return {
      code: 'rate_limited',
      retryable: true,
      retryAfterMs: extractRetryAfter(err) ?? 5_000,
      severity: 'transient',
    };
  }

  if (status === 529 || status === 503) {
    return {
      code: 'overloaded',
      retryable: true,
      retryAfterMs: extractRetryAfter(err) ?? 10_000,
      severity: 'transient',
    };
  }

  if (status === 401) {
    return { code: 'auth_error', retryable: false, severity: 'critical' };
  }

  if (
    status === 402 ||
    message.includes('insufficient') ||
    message.includes('credit')
  ) {
    return {
      code: 'credits_exhausted',
      retryable: false,
      severity: 'critical',
    };
  }

  if (
    !status &&
    (message.includes('fetch') ||
      message.includes('network') ||
      message.includes('connection error') ||
      message.includes('econnrefused') ||
      message.includes('econnreset') ||
      message.includes('etimedout') ||
      message.includes('timeout') ||
      message.includes('timed out') ||
      message.includes('aborted') ||
      err instanceof TypeError)
  ) {
    return {
      code: 'network',
      retryable: true,
      retryAfterMs: 3_000,
      severity: 'transient',
    };
  }

  return { code: 'internal', retryable: false, severity: 'critical' };
}

/**
 * Map a classified error code to an HTTP status for the edge function response.
 */
export function mapClassifiedToHTTP(code: AIErrorCode): number {
  switch (code) {
    case 'rate_limited':
      return 429;
    case 'overloaded':
      return 503;
    case 'auth_error':
      return 502;
    case 'credits_exhausted':
      return 502;
    case 'network':
      return 502;
    case 'internal':
      return 500;
  }
}

function extractStatus(err: unknown): number | undefined {
  if (err && typeof err === 'object') {
    if ('status' in err && typeof err.status === 'number') {
      return err.status;
    }
    if (
      'error' in err &&
      typeof err.error === 'object' &&
      err.error !== null &&
      'status' in err.error &&
      typeof err.error.status === 'number'
    ) {
      return err.error.status;
    }
  }
  return undefined;
}

function extractMessage(err: unknown): string {
  if (err instanceof Error) return err.message.toLowerCase();
  if (typeof err === 'string') return err.toLowerCase();
  if (err && typeof err === 'object' && 'message' in err) {
    return String(err.message).toLowerCase();
  }
  return '';
}

function extractRetryAfter(err: unknown): number | undefined {
  if (err && typeof err === 'object') {
    const headers: unknown = 'headers' in err ? err.headers : undefined;
    if (headers && typeof headers === 'object') {
      const retryAfter: unknown =
        'get' in headers && typeof headers.get === 'function'
          ? headers.get('retry-after')
          : 'retry-after' in headers
            ? headers['retry-after']
            : undefined;
      if (retryAfter) {
        const seconds = Number(retryAfter);
        if (!Number.isNaN(seconds)) return seconds * 1000;
      }
    }
  }
  return undefined;
}
