/**
 * @fileoverview Change Plan — Supabase Edge Function
 * @description Wraps the shared `changeUserPlan` for Supabase.
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import type { StripeBackConfig } from '@donotdev/core/server';

import { subscriptionOwner } from './subscriptionOwner.js';
import { changeUserPlan } from '../../shared/billing/helpers/subscriptionManagement.js';
import { initStripe } from '../../shared/billing/stripeClient.js';
import { changePlanRequestSchema } from '../../shared/billing/subscriptionRequests.js';
import { requireEnv } from '../../shared/env.js';
import { createSupabaseHandler } from '../baseFunction.js';
import { createSupabaseAuthProvider } from '../helpers/authProvider.js';
import { createAdminClient } from '../serviceClient.js';

/**
 * Create a Supabase Edge Function handler for plan changes.
 * Acts on the caller's subscription; an admin may name another user with `userId`.
 *
 * @param billingConfig - Billing configuration with product definitions
 * @returns `(req: Request) => Promise<Response>` handler
 *
 * @version 0.1.0
 * @since 0.5.0
 */
export function createChangePlan(billingConfig: StripeBackConfig) {
  return createSupabaseHandler(
    'change-plan',
    changePlanRequestSchema,
    async (data, ctx) => {
      const userId = subscriptionOwner(data.userId, ctx);
      initStripe(requireEnv('STRIPE_SECRET_KEY'));
      const authProvider = createSupabaseAuthProvider(createAdminClient());
      return changeUserPlan(
        userId,
        data.newPriceId,
        data.billingConfigKey,
        billingConfig,
        authProvider
      );
    }
  );
}
