/**
 * @fileoverview The Vercel claims routes answer an HTTP status when they refuse; they threw, so
 * the caller got a bare 500.
 */

import type { NextApiRequest, NextApiResponse } from 'next';

import { expect, it, vi } from 'vitest';

import { DoNotDevError } from '../../shared/errorHandling';

const auth = vi.hoisted(() => ({ verify: async (): Promise<string> => 'user-1' }));
vi.mock('../../shared/utils/internal/auth.js', () => ({
  verifyAuthToken: () => auth.verify(),
}));

import getClaims from '../api/auth/get-custom-claims';
import getStatus from '../api/auth/get-user-auth-status';
import removeClaims from '../api/auth/remove-custom-claims';
import { createSetCustomClaimsHandler } from '../api/auth/set-custom-claims';

const setClaims = createSetCustomClaimsHandler({ allowedClaimKeys: ['theme'] });

const answerOf = async (
  handler: (req: NextApiRequest, res: NextApiResponse) => Promise<unknown>,
  method: string,
  body?: unknown
) => {
  const sent = { status: 0, body: undefined as unknown };
  const res = {
    status(code: number) {
      sent.status = code;
      return this;
    },
    json(value: unknown) {
      sent.body = value;
      return this;
    },
  };
  await handler({ method, body, headers: {} } as never, res as never);
  return sent;
};

it('answers 401 without a valid token', async () => {
  auth.verify = async () => {
    throw new DoNotDevError('Missing token', 'unauthenticated');
  };
  for (const [handler, method] of [
    [getClaims, 'GET'],
    [getStatus, 'GET'],
    [removeClaims, 'POST'],
    [setClaims, 'POST'],
  ] as const) {
    expect(await answerOf(handler, method)).toEqual({
      status: 401,
      body: { error: 'Missing token' },
    });
  }
});

it('answers 400 to a missing or misshapen body, 403 to a protected claim', async () => {
  auth.verify = async () => 'user-1';
  expect((await answerOf(setClaims, 'POST')).status).toBe(400);
  expect((await answerOf(setClaims, 'POST', { customClaims: ['theme'] })).status).toBe(400);
  expect((await answerOf(removeClaims, 'POST')).status).toBe(400);
  expect((await answerOf(removeClaims, 'POST', { claimsToRemove: ['role'] })).status).toBe(403);
});
