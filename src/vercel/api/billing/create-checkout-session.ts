/**
 * @fileoverview Create checkout session API handler
 * @description Vercel API route for creating Stripe checkout sessions.
 * Delegates to the shared createCheckoutAlgorithm (SSOT).
 *
 * @version 0.2.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */

import type { NextApiRequest, NextApiResponse } from 'next';

import { CreateCheckoutSessionRequestSchema } from '@donotdev/core/server';
import type {
  CreateCheckoutSessionRequest,
  StripeBackConfig,
} from '@donotdev/core/server';

import { resolveBillingBackend } from './backend.js';
import type { VercelBillingOptions } from './backend.js';
import { assertCheckoutRedirects } from '../../../shared/billing/checkoutValidation.js';
import { createCheckoutAlgorithm } from '../../../shared/billing/createCheckout.js';
import { initStripe } from '../../../shared/billing/stripeClient.js';
import { stripeSessionProvider } from '../../../shared/billing/stripeSessionProvider.js';
import { requireEnv } from '../../../shared/env.js';
import { createVercelBaseFunction } from '../../baseFunction.js';

/**
 * Business logic for creating checkout sessions
 * Base function handles: validation, auth, rate limiting, monitoring
 */
async function createCheckoutSessionLogic(
  res: NextApiResponse,
  data: CreateCheckoutSessionRequest,
  context: { uid: string },
  billingConfig: StripeBackConfig,
  options: VercelBillingOptions
) {
  assertCheckoutRedirects(data);
  initStripe(requireEnv('STRIPE_SECRET_KEY'));

  const { authProvider } = await resolveBillingBackend(options.backend);

  const result = await createCheckoutAlgorithm(
    data,
    context.uid,
    stripeSessionProvider,
    authProvider,
    billingConfig
  );

  return res.status(200).json(result);
}

/**
 * Vercel API handler for creating checkout sessions
 *
 * @example
 * ```typescript
 * // api/billing/create-checkout-session.ts
 * import { createCheckoutSession } from '@donotdev/functions/vercel';
 * import { billingConfig } from '../../config/billing';
 *
 * export default createCheckoutSession(billingConfig, { backend: 'supabase' });
 * ```
 *
 * @param billingConfig - App back config
 * @param options - Backend of the app (token verification, rate limiting, user lookup)
 *
 * @version 0.2.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
export function createCheckoutSession(
  billingConfig: StripeBackConfig,
  options: VercelBillingOptions
) {
  return createVercelBaseFunction(
    'POST',
    CreateCheckoutSessionRequestSchema,
    'create_checkout_session',
    (_req: NextApiRequest, res, data, context) =>
      createCheckoutSessionLogic(res, data, context, billingConfig, options),
    undefined,
    options.backend
  );
}
