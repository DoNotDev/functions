/**
 * @fileoverview Cancel Subscription — Supabase Edge Function
 * @description Wraps the shared `cancelUserSubscription` for Supabase.
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import { subscriptionOwner } from './subscriptionOwner.js';
import { cancelUserSubscription } from '../../shared/billing/helpers/subscriptionManagement.js';
import { initStripe } from '../../shared/billing/stripeClient.js';
import { subscriptionRequestSchema } from '../../shared/billing/subscriptionRequests.js';
import { requireEnv } from '../../shared/env.js';
import { createSupabaseHandler } from '../baseFunction.js';
import { createSupabaseAuthProvider } from '../helpers/authProvider.js';
import { createAdminClient } from '../serviceClient.js';

/**
 * Create a Supabase Edge Function handler for subscription cancellation.
 * Acts on the caller's subscription; an admin may name another user with `userId`.
 *
 * @returns `(req: Request) => Promise<Response>` handler
 *
 * @version 0.1.0
 * @since 0.5.0
 */
export function createCancelSubscription() {
  return createSupabaseHandler(
    'cancel-subscription',
    subscriptionRequestSchema,
    async (data, ctx) => {
      const userId = subscriptionOwner(data.userId, ctx);
      initStripe(requireEnv('STRIPE_SECRET_KEY'));
      const authProvider = createSupabaseAuthProvider(createAdminClient());
      return cancelUserSubscription(userId, authProvider);
    }
  );
}
