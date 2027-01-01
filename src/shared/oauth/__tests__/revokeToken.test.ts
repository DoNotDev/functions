/**
 * @fileoverview Each provider is revoked with its own request, and a failure is reported without the token
 *
 * @version 0.1.0
 * @since 0.5.3
 * @author AMBROISE PARK Consulting
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { revokeProviderTokens } from '../revokeToken';

const fetchMock = vi.fn();
const warn = vi.fn();

const sent = () =>
  fetchMock.mock.calls.map(([url, init]) => [url, init as RequestInit] as const);

describe('revokeProviderTokens', () => {
  beforeEach(() => {
    for (const provider of ['GITHUB', 'REDDIT', 'SPOTIFY', 'SLACK']) {
      vi.stubEnv(`${provider}_CLIENT_ID`, 'id');
      vi.stubEnv(`${provider}_CLIENT_SECRET`, 'secret');
    }
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'warn').mockImplementation(warn);
    warn.mockReset();
    fetchMock.mockReset();
    fetchMock.mockImplementation(
      async () => new Response(null, { status: 204 })
    );
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('deletes the GitHub token of the app with basic authentication', async () => {
    expect(await revokeProviderTokens('github', { accessToken: 'a' })).toBe(
      false
    );
    const [url, init] = sent()[0]!;
    expect(url).toBe('https://api.github.com/applications/id/token');
    expect(init.method).toBe('DELETE');
    expect(init.headers).toMatchObject({
      Authorization: `Basic ${btoa('id:secret')}`,
    });
    expect(init.body).toBe(JSON.stringify({ access_token: 'a' }));
  });

  it('revokes the refresh token where it ends the grant, both where not documented', async () => {
    const tokens = { accessToken: 'a', refreshToken: 'r' };
    await revokeProviderTokens('reddit', tokens);
    await revokeProviderTokens('spotify', tokens);
    expect(sent().map(([, init]) => init.body)).toEqual([
      'token=r',
      'token=r',
      'token=a',
    ]);
  });

  it('calls nothing for a provider without a revocation endpoint', async () => {
    for (const provider of ['linkedin', 'medium', 'supabase', 'unknown']) {
      expect(await revokeProviderTokens(provider, { accessToken: 'a' })).toBe(
        false
      );
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reports a refusal, Slack answering 200 included, without the token', async () => {
    fetchMock.mockImplementation(async () =>
      Response.json({ ok: false, error: 'invalid_auth' })
    );
    expect(
      await revokeProviderTokens('slack', { accessToken: 'hidden' })
    ).toBe(true);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('hidden');
  });

  it('reports missing client credentials', async () => {
    expect(await revokeProviderTokens('discord', { accessToken: 'a' })).toBe(
      true
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
