/**
 * @fileoverview Set Custom Claims Supabase Edge Function
 * @description Merges custom claims into the user's app_metadata.
 * Mirrors the Firebase pattern: consumer provides an explicit allowlist,
 * framework enforces a blocklist as safety net.
 *
 * @version 0.2.0
 * @since 0.6.0
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import { IDEMPOTENCY_KEY_HEADER } from '@donotdev/core/server';

import {
  idempotent,
  readIdempotencyKey,
} from '../../shared/idempotency/index.js';
import { postgresIdempotencyKeys } from '../../shared/idempotency/postgres.js';
import {
  assertClaimsAllowed,
  selfAssignableClaims,
} from '../../shared/utils/internal/claims.js';
import { createSupabaseHandler } from '../baseFunction.js';
import { createAdminClient } from '../serviceClient.js';

const setCustomClaimsSchema = v.object({
  customClaims: v.record(v.string(), v.unknown()),
  idempotencyKey: v.optional(v.string()),
});

/** Options for the set-custom-claims edge function factory. */
export interface SetCustomClaimsOptions {
  /** Explicit allowlist of claim keys users may set on themselves. Required. */
  allowedClaimKeys: string[];
}

/**
 * Create a Supabase Edge Function handler for setting custom claims (app_metadata).
 *
 * Consumers MUST specify which claim keys are self-assignable.
 * The framework enforces a blocklist as a safety net even if the consumer
 * accidentally includes a privilege key.
 *
 * @param options - Configuration with allowedClaimKeys
 * @returns `(req: Request) => Promise<Response>` handler
 *
 * @example
 * ```typescript
 * // supabase/functions/set-custom-claims/index.ts
 * import { createSetCustomClaims } from '@donotdev/functions/supabase';
 * Deno.serve(createSetCustomClaims({ allowedClaimKeys: ['theme', 'locale'] }));
 * ```
 *
 * @version 0.2.0
 * @since 0.6.0
 */
export function createSetCustomClaims(options: SetCustomClaimsOptions) {
  const allowedKeys = selfAssignableClaims(options.allowedClaimKeys);

  return createSupabaseHandler(
    'set-custom-claims',
    setCustomClaimsSchema,
    async (data, ctx) => {
      assertClaimsAllowed(data.customClaims, allowedKeys);

      const key = readIdempotencyKey(
        ctx.headers.get(IDEMPOTENCY_KEY_HEADER),
        data
      );
      const supabaseAdmin = createAdminClient();
      const keys = postgresIdempotencyKeys(supabaseAdmin);
      return idempotent(
        keys,
        {
          caller: ctx.uid,
          operation: 'set_custom_claims',
          key,
          input: data.customClaims,
        },
        async () => {
          const {
            data: { user },
            error: getUserError,
          } = await supabaseAdmin.auth.admin.getUserById(ctx.uid);
          if (getUserError || !user) {
            throw new Error('User not found');
          }

          const existingClaims = (user.app_metadata ?? {}) as Record<
            string,
            unknown
          >;
          const updatedClaims = { ...existingClaims, ...data.customClaims };

          const { error: updateError } =
            await supabaseAdmin.auth.admin.updateUserById(ctx.uid, {
              app_metadata: data.customClaims,
            });
          if (updateError) throw updateError;

          return { success: true, customClaims: updatedClaims };
        }
      );
    },
    'user'
  );
}
