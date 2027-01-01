/**
 * @fileoverview Remove Custom Claims Supabase Edge Function
 * @description Removes specific keys from the user's app_metadata.
 * Blocklist prevents removal of security-critical claims.
 *
 * @version 0.2.0
 * @since 0.6.0
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import { assertNoProtectedClaims } from '../../shared/utils/internal/claims.js';
import { createSupabaseHandler } from '../baseFunction.js';
import { createAdminClient } from '../serviceClient.js';

const removeCustomClaimsSchema = v.object({
  claimsToRemove: v.pipe(
    v.array(v.string()),
    v.minLength(1, 'At least one claim key is required')
  ),
});

/**
 * Create a Supabase Edge Function handler for removing custom claims from app_metadata.
 *
 * @returns `(req: Request) => Promise<Response>` handler
 *
 * @example
 * ```typescript
 * // supabase/functions/remove-custom-claims/index.ts
 * import { createRemoveCustomClaims } from '@donotdev/functions/supabase';
 * Deno.serve(createRemoveCustomClaims());
 * ```
 *
 * @version 0.2.0
 * @since 0.6.0
 */
export function createRemoveCustomClaims() {
  return createSupabaseHandler(
    'remove-custom-claims',
    removeCustomClaimsSchema,
    async (data, ctx) => {
      assertNoProtectedClaims(data.claimsToRemove, 'removed');

      const supabaseAdmin = createAdminClient();
      const {
        data: { user },
        error: getUserError,
      } = await supabaseAdmin.auth.admin.getUserById(ctx.uid);
      if (getUserError || !user) {
        throw new Error('User not found');
      }

      const existingClaims = { ...(user.app_metadata ?? {}) } as Record<
        string,
        unknown
      >;
      for (const key of data.claimsToRemove) {
        delete existingClaims[key];
      }

      const removals = Object.fromEntries(
        data.claimsToRemove.map((key) => [key, null])
      );
      const { error: updateError } =
        await supabaseAdmin.auth.admin.updateUserById(ctx.uid, {
          app_metadata: removals,
        });
      if (updateError) throw updateError;

      return { success: true, customClaims: existingClaims };
    },
    'user'
  );
}
