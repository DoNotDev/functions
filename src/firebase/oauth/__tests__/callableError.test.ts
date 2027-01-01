/**
 * @fileoverview The OAuth callables never send an internal error to the browser
 */

import { HttpsError } from 'firebase-functions/v2/https';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@donotdev/firebase/server', () => ({
  getFirebaseAdminFirestore: () => {
    throw new Error('connect ECONNREFUSED 10.0.0.7:8080 key=secret');
  },
  FieldValue: {},
}));

import { callableError } from '../callableError';
import { getConnections } from '../getConnections';

describe('callableError', () => {
  it('keeps an HttpsError and hides anything else', () => {
    const refused = new HttpsError('not-found', 'No connection');
    expect(callableError(refused, 'Failed')).toBe(refused);
    expect(callableError(new Error('secret'), 'Failed')).toMatchObject({
      code: 'internal',
      message: 'Failed',
    });
  });

  it('getConnections answers without the internal text', async () => {
    const request = {
      auth: { uid: 'user-1', token: {}, rawToken: 'raw' },
      data: {},
      rawRequest: {},
      acceptsStreaming: false,
    } as unknown as Parameters<typeof getConnections.run>[0];
    const error = await Promise.resolve(getConnections.run(request)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpsError);
    expect(String((error as HttpsError).message)).not.toMatch(/ECONNREFUSED|secret/);
  });
});
