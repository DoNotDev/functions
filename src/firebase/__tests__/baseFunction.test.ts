/**
 * @fileoverview A refused callable names its reason to the caller; the logs hold no request value
 *
 * @version 0.1.0
 * @since 0.5.3
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { logged, checkLimit } = vi.hoisted(() => ({
  logged: [] as unknown[],
  checkLimit: vi.fn(),
}));

vi.mock('firebase-functions/v2', () => {
  const log = (...args: unknown[]) => logged.push(args);
  return { logger: { info: log, warn: log, error: log } };
});
vi.mock('../../shared/utils/internal/rateLimiter.js', () => ({
  checkRateLimitWithFirestore: checkLimit,
  DEFAULT_RATE_LIMITS: { api: {} },
}));

import { createBaseFunction } from '../baseFunction';

const fn = createBaseFunction(
  {},
  v.object({ email: v.pipe(v.string(), v.email()) }),
  'op',
  async () => ({ done: true }),
  'admin'
);
const call = (role: string | null, email = 'jane@example.com') =>
  fn.run({
    ...(role && { auth: { uid: 'u1', token: { role }, rawToken: 'raw' } }),
    data: { email },
    rawRequest: { headers: {} },
    acceptsStreaming: false,
  } as never);

describe('createBaseFunction', () => {
  beforeEach(() => {
    vi.stubEnv('DISABLE_RATE_LIMITING', '');
    checkLimit.mockReset();
    checkLimit.mockResolvedValue({ allowed: true });
    logged.length = 0;
  });
  afterEach(() => vi.unstubAllEnvs());

  it('answers unauthenticated, permission-denied and resource-exhausted, not internal', async () => {
    await expect(call(null)).rejects.toMatchObject({ code: 'unauthenticated' });
    await expect(call('user')).rejects.toMatchObject({
      code: 'permission-denied',
    });
    checkLimit.mockResolvedValue({ allowed: false, blockRemainingSeconds: 9 });
    await expect(call('admin')).rejects.toMatchObject({
      code: 'resource-exhausted',
    });
  });

  it('logs the field names, never the values', async () => {
    await call('admin');
    await expect(call('admin', 'jane-secret')).rejects.toMatchObject({
      code: 'invalid-argument',
    });
    expect(JSON.stringify(logged)).toContain('email');
    expect(JSON.stringify(logged)).not.toContain('jane');
  });
});
