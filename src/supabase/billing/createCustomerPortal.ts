/**
 * @fileoverview Create Customer Portal — Supabase Edge Function
 * @description Wraps the shared `createCustomerPortalSession` for Supabase.
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import { subscriptionOwner } from './subscriptionOwner.js';
import { createCustomerPortalSession } from '../../shared/billing/helpers/subscriptionManagement.js';
import { initStripe } from '../../shared/billing/stripeClient.js';
import { customerPortalRequestSchema } from '../../shared/billing/subscriptionRequests.js';
import { requireEnv } from '../../shared/env.js';
import { createSupabaseHandler } from '../baseFunction.js';
import { createSupabaseAuthProvider } from '../helpers/authProvider.js';
import { createAdminClient } from '../serviceClient.js';

/**
 * Create a Supabase Edge Function handler for Stripe Customer Portal.
 * Opens the caller's portal; an admin may name another user with `userId`.
 *
 * @returns `(req: Request) => Promise<Response>` handler
 *
 * @version 0.1.0
 * @since 0.5.0
 */
export function createCustomerPortal() {
  return createSupabaseHandler(
    'create-customer-portal',
    customerPortalRequestSchema,
    async (data, ctx) => {
      const userId = subscriptionOwner(data.userId, ctx);
      initStripe(requireEnv('STRIPE_SECRET_KEY'));
      const authProvider = createSupabaseAuthProvider(createAdminClient());
      return createCustomerPortalSession(userId, authProvider, data.returnUrl);
    }
  );
}
