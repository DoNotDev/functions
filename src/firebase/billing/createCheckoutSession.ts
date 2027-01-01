/**
 * @fileoverview Create checkout session Firebase function
 * @description Firebase callable function for creating Stripe checkout sessions.
 * Delegates to shared createCheckoutAlgorithm (SSOT).
 *
 * @version 0.3.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */

import type {
  CallableFunction,
  CallableRequest,
} from 'firebase-functions/v2/https';
import type Stripe from 'stripe';

import type {
  CreateCheckoutSessionRequest,
  StripeBackConfig,
} from '@donotdev/core/server';
import { CreateCheckoutSessionRequestSchema } from '@donotdev/core/server';

import { assertCheckoutRedirects, assertCheckoutSessionMetadata } from '../../shared/billing/checkoutValidation.js';
import { createCheckoutAlgorithm } from '../../shared/billing/createCheckout.js';
import type { StripeSessionProvider } from '../../shared/billing/createCheckout.js';
import { initStripe, validateStripeEnvironment } from '../../shared/billing/stripeClient.js';
import { stripeSessionProvider } from '../../shared/billing/stripeSessionProvider.js';
import { createBaseFunction } from '../baseFunction.js';
import { STRIPE_CONFIG } from '../config/constants.js';
import { stripeSecretKey } from '../config/secrets.js';
import { firebaseAuthProvider } from '../helpers/authProvider.js';

/** Stripe options plus the secrets this function reads (bound at deploy). */
const CHECKOUT_CONFIG = { ...STRIPE_CONFIG, secrets: [stripeSecretKey] };

/**
 * Business logic for creating Stripe checkout session.
 * Uses shared algorithm - same as Supabase and Vercel handlers.
 */
async function createCheckoutSessionLogic(
  data: CreateCheckoutSessionRequest,
  context: {
    uid: string;
    request: CallableRequest<CreateCheckoutSessionRequest>;
  },
  billingConfig: StripeBackConfig
) {
  assertCheckoutRedirects(data);
  initStripe(stripeSecretKey.value());
  validateStripeEnvironment();

  const stripeProvider: StripeSessionProvider = {
    ...stripeSessionProvider,
    async createStripeSession(params) {
      /** @grill-refuted Firebase-only by design (0.1.x parity); nothing reads firebaseUid, userId is the cross-provider key. */
      const firebaseUid = context.uid;
      const sessionParams: Stripe.Checkout.SessionCreateParams = {
        ...params,
        metadata: { ...params.metadata, firebaseUid },
        ...(params.subscription_data && {
          subscription_data: {
            ...params.subscription_data,
            metadata: { ...params.subscription_data.metadata, firebaseUid },
          },
        }),
      };
      assertCheckoutSessionMetadata(sessionParams);
      return stripeSessionProvider.createStripeSession(sessionParams);
    },
  };

  return createCheckoutAlgorithm(
    data,
    context.uid,
    stripeProvider,
    firebaseAuthProvider,
    billingConfig
  );
}

/**
 * Create Firebase function for checkout session creation.
 * Declares the `STRIPE_SECRET_KEY` secret, so the deploy binds it to this function.
 */
export function createCheckoutSession(
  billingConfig: StripeBackConfig
): CallableFunction<
  CreateCheckoutSessionRequest,
  Promise<{ sessionId: string; sessionUrl: string | null }>
> {
  return createBaseFunction<
    CreateCheckoutSessionRequest,
    { sessionId: string; sessionUrl: string | null }
  >(
    CHECKOUT_CONFIG,
    CreateCheckoutSessionRequestSchema,
    'create_checkout_session',
    (data, context) => createCheckoutSessionLogic(data, context, billingConfig)
  );
}
