/**
 * @fileoverview Refresh writes the connection that holds the token; disconnect revokes at the provider
 *
 * @version 0.1.0
 * @since 0.5.3
 * @author AMBROISE PARK Consulting
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { docs } = vi.hoisted(() => ({
  docs: [] as {
    data: () => Record<string, unknown>;
    ref: { update: ReturnType<typeof vi.fn>; delete: ReturnType<typeof vi.fn> };
  }[],
}));

vi.mock('@donotdev/firebase/server', () => {
  const query = {
    where: () => query,
    get: async () => ({ docs, empty: docs.length === 0 }),
  };
  return {
    getFirebaseAdminFirestore: () => ({ collection: () => query }),
    FieldValue: { serverTimestamp: () => 'now' },
  };
});

import { disconnect } from '../disconnect';
import { createRefreshToken } from '../refreshToken';

const connection = (purpose: string, refreshToken: string) => ({
  data: () => ({
    purpose,
    credentials: { accessToken: `access-${purpose}`, refreshToken },
  }),
  ref: { update: vi.fn(), delete: vi.fn() },
});

const call = (data: unknown) =>
  ({
    auth: { uid: 'user-1', token: {}, rawToken: 'raw' },
    data,
    rawRequest: {},
    acceptsStreaming: false,
  }) as never;

const fetchMock = vi.fn();

describe('Firebase OAuth connections', () => {
  beforeEach(() => {
    vi.stubEnv('GOOGLE_CLIENT_ID', 'id');
    vi.stubEnv('GOOGLE_CLIENT_SECRET', 'secret');
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () =>
      Response.json({ access_token: 'new', token_type: 'Bearer' })
    );
    docs.length = 0;
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const refresh = (refreshToken: string) =>
    createRefreshToken(['google']).run(
      call({
        provider: 'google',
        refreshToken,
        redirectUri: 'https://app.example/callback',
      })
    );

  it('refresh stores the token on the connection of its purpose only', async () => {
    const signIn = connection('authentication', 'r1');
    const api = connection('api-access', 'r2');
    docs.push(signIn, api);
    await refresh('r2');
    expect(signIn.ref.update).not.toHaveBeenCalled();
    expect(api.ref.update).toHaveBeenCalledWith(
      expect.objectContaining({
        credentials: expect.objectContaining({
          accessToken: 'new',
          refreshToken: 'r2',
        }),
      })
    );
  });

  it('refresh refuses a token no connection of the caller holds, before the provider is asked', async () => {
    docs.push(connection('api-access', 'r2'));
    await expect(refresh('stolen')).rejects.toMatchObject({
      code: 'not-found',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('disconnect revokes the token at the provider', async () => {
    const api = connection('api-access', 'r2');
    docs.push(api);
    await disconnect.run(call({ provider: 'google', purpose: 'api-access' }));
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'https://oauth2.googleapis.com/revoke'
    );
    expect(api.ref.delete).toHaveBeenCalled();
  });
});
