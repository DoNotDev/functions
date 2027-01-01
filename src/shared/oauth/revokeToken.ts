/**
 * @fileoverview OAuth token revocation
 * @description The one way both backends revoke a stored token at its provider:
 * each provider's own method, authentication and body.
 *
 * @version 0.1.0
 * @since 0.5.3
 * @author AMBROISE PARK Consulting
 */

import { OAUTH_PARTNERS, type OAuthPartnerId } from '@donotdev/core/server';

import { readEnv } from '../env.js';

/** The tokens a connection stores. */
export interface StoredOAuthTokens {
  /** Access token */
  accessToken?: string;
  /** Refresh token, when the provider issued one */
  refreshToken?: string;
}

const REVOKE_TIMEOUT_MS = 10_000;

/** Providers that document that revoking the refresh token ends the whole grant. */
const REFRESH_ENDS_GRANT = new Set(['google', 'youtube', 'discord', 'reddit']);

/** Providers that document no such cascade: each token is revoked (RFC 7009). */
const REVOKE_EACH_TOKEN = new Set(['twitter', 'spotify']);

function tokensToRevoke(
  provider: string,
  { accessToken, refreshToken }: StoredOAuthTokens
): string[] {
  const chosen = REVOKE_EACH_TOKEN.has(provider)
    ? [refreshToken, accessToken]
    : REFRESH_ENDS_GRANT.has(provider)
      ? [refreshToken || accessToken]
      : [accessToken];
  return chosen.filter((token): token is string => !!token);
}

function credential(provider: string, kind: 'ID' | 'SECRET'): string {
  const key = `${provider.toUpperCase()}_CLIENT_${kind}`;
  const value = readEnv(key);
  if (!value) throw new Error(`${key} is not set`);
  return value;
}

function basicAuth(provider: string): string {
  return `Basic ${btoa(`${credential(provider, 'ID')}:${credential(provider, 'SECRET')}`)}`;
}

function revocationRequest(
  provider: string,
  url: string,
  token: string
): [string, RequestInit] {
  const form = (
    params: Record<string, string>,
    headers: Record<string, string> = {}
  ): RequestInit => ({
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      ...headers,
    },
    body: new URLSearchParams(params).toString(),
  });

  switch (provider) {
    case 'google':
    case 'youtube':
      return [url, form({ token })];
    case 'twitch':
      return [url, form({ client_id: credential(provider, 'ID'), token })];
    case 'slack':
      return [
        url,
        { method: 'POST', headers: { Authorization: `Bearer ${token}` } },
      ];
    case 'github':
      return [
        url.replace('{client_id}', credential(provider, 'ID')),
        {
          method: 'DELETE',
          headers: {
            Accept: 'application/vnd.github+json',
            Authorization: basicAuth(provider),
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ access_token: token }),
        },
      ];
    case 'notion':
      return [
        url,
        {
          method: 'POST',
          headers: {
            Authorization: basicAuth(provider),
            'Content-Type': 'application/json',
            'Notion-Version': '2026-03-11',
          },
          body: JSON.stringify({ token }),
        },
      ];
    default:
      return [url, form({ token }, { Authorization: basicAuth(provider) })];
  }
}

async function revokeOne(
  provider: string,
  url: string,
  token: string
): Promise<void> {
  const [target, init] = revocationRequest(provider, url, token);
  const response = await fetch(target, {
    ...init,
    signal: AbortSignal.timeout(REVOKE_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  if (provider === 'slack') {
    const body: { ok?: boolean; error?: string } = await response.json();
    if (!body.ok) throw new Error(body.error ?? 'refused');
  }
}

/**
 * Revoke a connection's tokens at the provider. Never throws: the caller
 * deletes the stored connection whatever happens here.
 *
 * Reads `{PROVIDER}_CLIENT_ID` and `{PROVIDER}_CLIENT_SECRET` when the
 * provider asks for them. A provider without a `revokeUrl` has nothing to call.
 *
 * @param provider - OAuth partner id
 * @param tokens - The stored tokens
 * @returns `true` when a revocation the provider offers failed (logged, without the token)
 *
 * @version 0.1.0
 * @since 0.5.3
 */
export async function revokeProviderTokens(
  provider: string,
  tokens: StoredOAuthTokens
): Promise<boolean> {
  if (!Object.hasOwn(OAUTH_PARTNERS, provider)) return false;
  const { endpoints } = OAUTH_PARTNERS[provider as OAuthPartnerId];
  const url = 'revokeUrl' in endpoints ? endpoints.revokeUrl : '';
  if (!url) return false;

  let failed = false;
  for (const token of tokensToRevoke(provider, tokens)) {
    try {
      await revokeOne(provider, url, token);
    } catch (error) {
      failed = true;
      console.warn(
        `Failed to revoke the token at ${provider}:`,
        error instanceof Error ? error.message : 'unknown error'
      );
    }
  }
  return failed;
}
