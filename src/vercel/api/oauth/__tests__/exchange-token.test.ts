/**
 * @fileoverview The Mastodon client secret goes to the server's own instance only
 *
 * @version 0.1.0
 * @since 0.5.3
 * @author AMBROISE PARK Consulting
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Logic = (
  req: unknown,
  res: unknown,
  data: unknown,
  context: { uid: string }
) => Promise<unknown>;

vi.mock('../../../baseFunction.js', () => ({
  createVercelBaseFunction: (
    _method: string,
    _schema: unknown,
    _operation: string,
    logic: Logic
  ) => logic,
}));

import exchangeToken from '../exchange-token';

const fetchMock = vi.fn();
const res = { status: () => res, json: (body: unknown) => body };
const exchange = (instance?: string) =>
  (exchangeToken() as unknown as Logic)(
    {},
    res,
    {
      provider: 'mastodon',
      code: 'code',
      redirectUri: 'https://app.example/callback',
      instance,
    },
    { uid: 'u1' }
  );

describe('exchangeToken, mastodon', () => {
  beforeEach(() => {
    vi.stubEnv('MASTODON_CLIENT_ID', 'id');
    vi.stubEnv('MASTODON_CLIENT_SECRET', 'secret');
    vi.stubEnv('MASTODON_INSTANCE_URL', 'https://mastodon.example/');
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () =>
      Response.json({ access_token: 'token' })
    );
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('exchanges at the configured instance', async () => {
    await exchange();
    await exchange('https://mastodon.example');
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      'https://mastodon.example/oauth/token',
      'https://mastodon.example/oauth/token',
    ]);
  });

  it.each(['https://attacker.example', 'not a url'])(
    'refuses an instance the request chose (%s)',
    async (instance) => {
      await expect(exchange(instance)).rejects.toThrow(
        'Invalid Mastodon instance'
      );
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );

  it('fails without a configured instance', async () => {
    vi.stubEnv('MASTODON_INSTANCE_URL', '');
    await expect(exchange('https://mastodon.example')).rejects.toThrow(
      'MASTODON_INSTANCE_URL'
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
