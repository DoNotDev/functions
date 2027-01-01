/**
 * @fileoverview The Vercel CRUD route under `ENFORCE_APP_CHECK=true`
 */

import type { NextApiRequest, NextApiResponse } from 'next';

import { afterAll, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.ENFORCE_APP_CHECK = 'true';
  process.env.DISABLE_RATE_LIMITING = 'true';
});
afterAll(() => {
  delete process.env.ENFORCE_APP_CHECK;
  delete process.env.DISABLE_RATE_LIMITING;
});

const read = vi.fn(async () => ({ exists: false, data: () => undefined }));
vi.mock('@donotdev/firebase/server', () => ({
  getFirebaseAdminApp: async () => ({}),
  getFirebaseAdminAuth: () => ({}),
  getFirebaseAdminFirestore: () => ({
    collection: () => ({ doc: () => ({ get: read }) }),
  }),
}));
vi.mock('firebase-admin/app-check', () => ({
  getAppCheck: () => ({
    verifyToken: async (token: string) => {
      if (token !== 'good') throw new Error('invalid');
      return { appId: 'app-1', token: {} };
    },
  }),
}));

import { contractNoteEntity } from '@dndev/test-entities';

import { createVercelCrudFunctions } from '../crud';

const route = createVercelCrudFunctions({ contractNoteEntity });

/** Send a guest's read with this App Check token. */
async function send(appToken?: string) {
  const answer = { status: 0, body: undefined as unknown };
  const res = {
    status: (status: number) => {
      answer.status = status;
      return res;
    },
    json: (value: unknown) => void (answer.body = value),
  };
  await route(
    {
      method: 'POST',
      headers: appToken ? { 'x-firebase-appcheck': appToken } : {},
      body: { _functionName: 'get_contract_notes', id: 'r1' },
      socket: { remoteAddress: '127.0.0.1' },
    } as unknown as NextApiRequest,
    res as unknown as NextApiResponse
  );
  return answer;
}

describe('REGRESSION: ENFORCE_APP_CHECK on the Vercel CRUD route', () => {
  it.each([
    ['no token', undefined],
    ['an invalid token', 'forged'],
  ])('refuses a request with %s before reading anything', async (_l, token) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await send(token)).toMatchObject({
      status: 401,
      body: { error: 'Missing or invalid App Check token' },
    });
    expect(read).not.toHaveBeenCalled();
  });

  it('a valid token reaches the function', async () => {
    const { body } = await send('good');
    expect(body).not.toMatchObject({
      error: 'Missing or invalid App Check token',
    });
  });
});
