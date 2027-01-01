/**
 * @fileoverview OAuth token refresh Supabase Edge Function
 * @description Supabase Edge Function for refreshing OAuth tokens
 *
 * @version 0.1.0
 * @since 0.1.0
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import {
  OAUTH_PARTNERS,
  type OAuthRefreshRequest,
} from '@donotdev/core/server';

import { readEnv } from '../../shared/env.js';
import { DoNotDevError } from '../../shared/errorHandling.js';
import { parseTokenResponse } from '../../shared/oauth/tokenResponse.js';
import { createSupabaseHandler } from '../baseFunction.js';
import type { SupabaseHandlerContext } from '../baseFunction.js';
import { createAdminClient } from '../serviceClient.js';

const refreshTokenSchema = v.object({
  provider: v.string() as v.BaseSchema<
    unknown,
    OAuthRefreshRequest['provider'],
    v.BaseIssue<unknown>
  >,
  refreshToken: v.pipe(v.string(), v.minLength(1, 'Refresh token is required')),
  redirectUri: v.pipe(v.string(), v.url('Valid redirect URI is required')),
});

/**
 * Create an OAuth token refresh Edge Function handler. The new token is stored on the caller's
 * connection holding the sent refresh token (a user may have one connection per purpose).
 *
 * @example
 * ```typescript
 * import { createRefreshToken } from '@donotdev/functions/supabase';
 * Deno.serve(createRefreshToken());
 * ```
 *
 * @version 0.1.0
 * @since 0.1.0
 */
export function createRefreshToken() {
  return createSupabaseHandler(
    'refresh-token',
    refreshTokenSchema,
    async (data: OAuthRefreshRequest, ctx: SupabaseHandlerContext) => {
      const { provider, refreshToken: refreshTokenValue, redirectUri } = data;

      const endpoints = OAUTH_PARTNERS[provider];
      if (!endpoints?.endpoints?.tokenUrl) {
        throw new Error(`Provider ${provider} does not support token refresh`);
      }

      const upper = provider.toUpperCase();
      const clientId = readEnv(`${upper}_CLIENT_ID`);
      const clientSecret = readEnv(`${upper}_CLIENT_SECRET`);

      if (!clientId || !clientSecret) {
        throw new Error(`Provider ${provider} is not configured`);
      }

      const supabaseAdmin = createAdminClient();
      const { data: connections, error: readError } = await supabaseAdmin
        .from('oauth_connections')
        .select('id, credentials')
        .eq('user_id', ctx.uid)
        .eq('provider', provider);
      if (readError) {
        throw new DoNotDevError(`Failed to read connections: ${readError.message}`, 'internal');
      }
      const connection = connections.find(
        (row) => row.credentials?.refreshToken === refreshTokenValue
      );
      if (!connection) {
        throw new DoNotDevError('OAuth connection not found', 'not-found');
      }

      const response = await fetch(endpoints.endpoints.tokenUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: clientId,
          client_secret: clientSecret,
          refresh_token: refreshTokenValue,
          redirect_uri: redirectUri,
        }).toString(),
      });

      if (!response.ok) {
        const errorText = await response.text();
        console.error(`Token refresh error for ${provider}:`, errorText);
        throw new Error(`Failed to refresh token: ${response.status}`);
      }

      const tokenData = parseTokenResponse(await response.json());

      const credentials = {
        accessToken: tokenData.access_token,
        refreshToken: tokenData.refresh_token || refreshTokenValue,
        expiresAt: tokenData.expires_in
          ? Math.floor(Date.now() / 1000) + tokenData.expires_in
          : null,
        scope: tokenData.scope ? tokenData.scope.split(' ') : [],
      };

      const { error: updateError } = await supabaseAdmin
        .from('oauth_connections')
        .update({
          credentials,
          updated_at: new Date().toISOString(),
        })
        .eq('id', connection.id);

      if (updateError) {
        throw new DoNotDevError(`Failed to store the new token: ${updateError.message}`, 'internal');
      }

      return { success: true, credentials };
    }
  );
}
