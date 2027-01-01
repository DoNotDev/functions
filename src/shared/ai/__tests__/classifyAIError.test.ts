import { describe, expect, it } from 'vitest';

import { classifyAIError } from '../classifyAIError';

describe('classifyAIError', () => {
  it.each(['connect ECONNREFUSED 1.2.3.4:443', 'read ECONNRESET', 'ETIMEDOUT', 'Connection error.', 'Request timed out.'])(
    '"%s" is a network error to retry',
    (message) => {
      expect(classifyAIError(new Error(message))).toMatchObject({ code: 'network', retryable: true });
    }
  );
});
