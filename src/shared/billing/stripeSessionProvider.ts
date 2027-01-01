/**
 * @fileoverview StripeSessionProvider on the shared Stripe client
 * @description Checkout Sessions and Tax Rates for `createCheckoutAlgorithm`, on every backend.
 * Internal: not re-exported from any package entry.
 *
 * @version 0.1.0
 * @since 0.5.3
 * @author AMBROISE PARK Consulting
 */

import type { StripeSessionProvider } from './createCheckout.js';
import { stripe } from './stripeClient.js';

/**
 * Creates Checkout Sessions and reads Tax Rates with the shared Stripe client.
 *
 * @version 0.1.0
 * @since 0.5.3
 */
export const stripeSessionProvider: StripeSessionProvider = {
  async createStripeSession(params) {
    const session = await stripe.checkout.sessions.create(params);
    return { id: session.id, url: session.url };
  },
  async retrieveTaxRate(taxRateId) {
    const rate = await stripe.taxRates.retrieve(taxRateId);
    return { id: rate.id, inclusive: rate.inclusive };
  },
};
