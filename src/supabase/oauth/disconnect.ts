/**
 * @fileoverview OAuth disconnect Supabase Edge Function
 * @description Supabase Edge Function for disconnecting OAuth providers
 *
 * @version 0.1.0
 * @since 0.1.0
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import type { OAuthPartnerId, OAuthPurpose } from '@donotdev/core/server';

import { DoNotDevError } from '../../shared/errorHandling.js';
import { revokeProviderTokens } from '../../shared/oauth/revokeToken.js';
import { createSupabaseHandler } from '../baseFunction.js';
import type { SupabaseHandlerContext } from '../baseFunction.js';
import { createAdminClient } from '../serviceClient.js';

const disconnectSchema = v.object({
  provider: v.string() as v.BaseSchema<
    unknown,
    OAuthPartnerId,
    v.BaseIssue<unknown>
  >,
  purpose: v.picklist(['authentication', 'api-access']) as v.BaseSchema<
    unknown,
    OAuthPurpose,
    v.BaseIssue<unknown>
  >,
});

/**
 * Create an OAuth disconnect Edge Function handler
 *
 * @example
 * ```typescript
 * import { createDisconnect } from '@donotdev/functions/supabase';
 * Deno.serve(createDisconnect());
 * ```
 *
 * @version 0.1.0
 * @since 0.1.0
 */
export function createDisconnect() {
  return createSupabaseHandler(
    'disconnect',
    disconnectSchema,
    async (
      data: { provider: OAuthPartnerId; purpose: OAuthPurpose },
      ctx: SupabaseHandlerContext
    ) => {
      const { provider, purpose } = data;

      const supabaseAdmin = createAdminClient();
      const { data: connection, error: readError } = await supabaseAdmin
        .from('oauth_connections')
        .select('credentials')
        .eq('user_id', ctx.uid)
        .eq('provider', provider)
        .eq('purpose', purpose)
        .maybeSingle();

      if (readError) {
        console.warn(
          `Failed to read the ${provider} connection to revoke it:`,
          readError.message
        );
      }
      const revocationFailed = readError
        ? true
        : await revokeProviderTokens(provider, connection?.credentials ?? {});

      const { error } = await supabaseAdmin
        .from('oauth_connections')
        .delete()
        .eq('user_id', ctx.uid)
        .eq('provider', provider)
        .eq('purpose', purpose);

      if (error) {
        throw new DoNotDevError(
          `Failed to disconnect: ${error.message}`,
          'internal'
        );
      }

      return revocationFailed
        ? { success: true, revocationFailed }
        : { success: true };
    }
  );
}
