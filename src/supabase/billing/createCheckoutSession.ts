/**
 * @fileoverview Create Checkout Session — Supabase Edge Function
 * @description Wraps the shared `createCheckoutAlgorithm` for Supabase.
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import { CreateCheckoutSessionRequestSchema } from '@donotdev/core/server';
import type {
  CreateCheckoutSessionRequest,
  StripeBackConfig,
} from '@donotdev/core/server';

import { assertCheckoutRedirects } from '../../shared/billing/checkoutValidation.js';
import { createCheckoutAlgorithm } from '../../shared/billing/createCheckout.js';
import { initStripe, validateStripeEnvironment } from '../../shared/billing/stripeClient.js';
import { stripeSessionProvider } from '../../shared/billing/stripeSessionProvider.js';
import { requireEnv } from '../../shared/env.js';
import { createSupabaseHandler } from '../baseFunction.js';
import { createSupabaseAuthProvider } from '../helpers/authProvider.js';
import { createAdminClient } from '../serviceClient.js';


/**
 * Create a Supabase Edge Function handler for Stripe checkout session creation.
 *
 * @param billingConfig - Billing configuration with product definitions
 * @returns `(req: Request) => Promise<Response>` handler
 *
 * @version 0.1.0
 * @since 0.5.0
 */
export function createCheckoutSession(billingConfig: StripeBackConfig) {
  return createSupabaseHandler(
    'create-checkout-session',
    CreateCheckoutSessionRequestSchema,
    async (data: CreateCheckoutSessionRequest, ctx) => {
      assertCheckoutRedirects(data);
      initStripe(requireEnv('STRIPE_SECRET_KEY'));
      validateStripeEnvironment();

      const authProvider = createSupabaseAuthProvider(createAdminClient());

      return createCheckoutAlgorithm(
        data,
        ctx.uid,
        stripeSessionProvider,
        authProvider,
        billingConfig
      );
    }
  );
}
