/**
 * @fileoverview Refresh Subscription Status — Supabase Edge Function
 * @description Wraps the shared `refreshUserSubscription` for Supabase.
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import { subscriptionOwner } from './subscriptionOwner.js';
import { refreshUserSubscription } from '../../shared/billing/helpers/subscriptionManagement.js';
import { initStripe } from '../../shared/billing/stripeClient.js';
import { subscriptionRequestSchema } from '../../shared/billing/subscriptionRequests.js';
import { requireEnv } from '../../shared/env.js';
import { createSupabaseHandler } from '../baseFunction.js';
import { createSupabaseAuthProvider } from '../helpers/authProvider.js';
import { createAdminClient } from '../serviceClient.js';

/**
 * Create a Supabase Edge Function handler for refreshing subscription status.
 * Acts on the caller's subscription; an admin may name another user with `userId`.
 *
 * @returns `(req: Request) => Promise<Response>` handler
 *
 * @version 0.1.0
 * @since 0.5.0
 */
export function createRefreshSubscriptionStatus() {
  return createSupabaseHandler(
    'refresh-subscription-status',
    subscriptionRequestSchema,
    async (data, ctx) => {
      const userId = subscriptionOwner(data.userId, ctx);
      initStripe(requireEnv('STRIPE_SECRET_KEY'));
      const authProvider = createSupabaseAuthProvider(createAdminClient());
      return refreshUserSubscription(userId, authProvider);
    }
  );
}
