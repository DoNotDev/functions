/**
 * @fileoverview OAuth token exchange API route
 * @description Vercel API route for exchanging OAuth codes for tokens
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */

import type { NextApiRequest, NextApiResponse } from 'next';
import type * as v from 'valibot';

import {
  OAUTH_PARTNERS,
  exchangeTokenSchema,
  type ExchangeTokenRequest,
  type TokenResponse,
} from '@donotdev/core/server';

import { parseTokenResponse } from '../../../shared/oauth/tokenResponse.js';
import {
  createSuccessResponse,
} from '../../../shared/utils.js';
import { createVercelBaseFunction } from '../../baseFunction.js';

/**
 * The token endpoint of the app's Mastodon instance (`MASTODON_INSTANCE_URL`). The client secret
 * goes there, so the server names it; a request naming another instance is refused.
 */
function mastodonTokenUrl(requested: string | undefined): string {
  const configured = process.env.MASTODON_INSTANCE_URL;
  if (!configured) {
    throw new Error('mastodon OAuth is not properly configured: set MASTODON_INSTANCE_URL');
  }
  const { origin, protocol } = new URL(configured);
  if (protocol !== 'https:') throw new Error('MASTODON_INSTANCE_URL must use HTTPS');
  if (requested && (!URL.canParse(requested) || new URL(requested).origin !== origin)) {
    throw new Error('Invalid Mastodon instance');
  }
  return `${origin}/oauth/token`;
}

/**
 * Business logic for exchanging OAuth tokens
 * Base function handles: validation, auth, rate limiting, monitoring
 */
async function exchangeTokenLogic(
  req: NextApiRequest,
  res: NextApiResponse,
  data: ExchangeTokenRequest,
  _context: { uid: string }
) {
  const { provider, code, redirectUri, codeVerifier, instance } = data;

  const tokenUrl =
    provider === 'mastodon'
      ? mastodonTokenUrl(instance)
      : OAUTH_PARTNERS[provider]?.endpoints?.tokenUrl;

  if (!tokenUrl) {
    throw new Error(`Provider ${provider} is not supported`);
  }

  const clientIdVar = `${provider.toUpperCase()}_CLIENT_ID`;
  const clientSecretVar = `${provider.toUpperCase()}_CLIENT_SECRET`;

  const clientId = process.env[clientIdVar];
  const clientSecret = process.env[clientSecretVar];

  if (!clientId || !clientSecret) {
    throw new Error(`${provider} OAuth is not properly configured`);
  }

  let bodyData: URLSearchParams | string;
  let headers: Record<string, string> = {
    'Content-Type': 'application/x-www-form-urlencoded',
    Accept: 'application/json',
  };

  if (provider === 'github') {
    headers['Content-Type'] = 'application/json';
    headers['User-Agent'] = 'DoNotDev-OAuth-Client';

    const githubBody: Record<string, string> = {
      client_id: clientId,
      client_secret: clientSecret,
      code,
      redirect_uri: redirectUri,
    };

    if (codeVerifier) {
      githubBody.code_verifier = codeVerifier;
    }

    bodyData = JSON.stringify(githubBody);
  } else {
    const params = new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: clientId,
      client_secret: clientSecret,
      code,
      redirect_uri: redirectUri,
    });

    if (codeVerifier) {
      params.append('code_verifier', codeVerifier);
    }

    bodyData = params;
  }

  const response = await fetch(tokenUrl, {
    method: 'POST',
    headers,
    body: bodyData,
  });

  if (!response.ok) {
    const errorText = await response.text();
    console.error(`Token exchange HTTP error`, {
      provider,
      status: response.status,
      statusText: response.statusText,
      error: errorText,
    });

    throw new Error(
      `Failed to exchange code for token: ${response.status} ${response.statusText}`
    );
  }

  const tokenData = parseTokenResponse(await response.json());

  const result: TokenResponse = {
    access_token: tokenData.access_token,
    token_type: tokenData.token_type || 'Bearer',
    expires_in: tokenData.expires_in,
    refresh_token: tokenData.refresh_token,
    scope: tokenData.scope,
    id_token: tokenData.id_token,
    created_at: tokenData.created_at || Math.floor(Date.now() / 1000),
  };

  return res.status(200).json(createSuccessResponse(result));
}

/**
 * Vercel API handler for exchanging OAuth tokens
 * Base function handles all common concerns automatically
 */
const exchangeToken = (
  customSchema?: v.BaseSchema<unknown, ExchangeTokenRequest, v.BaseIssue<unknown>>
) => {
  const schema = customSchema || exchangeTokenSchema;
  return createVercelBaseFunction(
    'POST',
    schema,
    'exchange_token',
    exchangeTokenLogic
  );
};

export default exchangeToken;
