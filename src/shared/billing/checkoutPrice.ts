/**
 * @fileoverview Single-price checkout (StripePayment / StripeSubscription)
 * @description Pricing from the back config, and the 0.1.x params → Stripe params mapping
 * used by `createCheckoutAlgorithm`.
 *
 * @version 0.2.0
 * @since 0.2.0
 * @author AMBROISE PARK Consulting
 */

import type Stripe from 'stripe';

import type {
  CheckoutMode,
  CheckoutSessionParams,
  CreateCheckoutSessionRequest,
  StripePaymentBackItem,
  StripeSubscriptionBackItem,
} from '@donotdev/core/server';


/** Price resolved for a single-price item (0.1.x rules). */
export interface PricePlan {
  /** Price charged */
  priceId: string;
  mode: CheckoutMode;
}

/**
 * Price and mode of a StripePayment / StripeSubscription item, from the back config only. A
 * request may name the priceId its page showed: another one than the config's is refused.
 */
export function resolvePricePlan(
  item: StripePaymentBackItem | StripeSubscriptionBackItem,
  request: CreateCheckoutSessionRequest
): PricePlan {
  const { billingConfigKey: key, priceId } = request;
  const [line] = request.lineItems;
  if (
    request.lineItems.length !== 1 ||
    !line ||
    line.productId !== key ||
    line.quantity !== 1
  ) {
    throw new Error(
      `'${key}' is a single-price item: lineItems must be [{ productId: '${key}', quantity: 1 }]`
    );
  }

  if (!item.priceId) {
    throw new Error(
      `'${key}' has no priceId in the back config: set one, or use StripeOrder for server-priced lines`
    );
  }
  if (priceId && priceId !== item.priceId) {
    throw new Error('Price ID mismatch with configuration');
  }
  return {
    priceId: item.priceId,
    mode: item.type === 'StripeSubscription' ? 'subscription' : 'payment',
  };
}

/** 0.1.x params → Stripe params (what the 0.1.x Firebase/Supabase providers sent). */
export function toStripeSessionParams(
  params: CheckoutSessionParams
): Stripe.Checkout.SessionCreateParams {
  const mode = params.mode || 'payment';
  return {
    mode,
    line_items: [
      { price: params.priceId, quantity: 1 },
    ],
    allow_promotion_codes: params.allowPromotionCodes,
    success_url: params.successUrl,
    cancel_url: params.cancelUrl,
    customer_email: params.customerEmail,
    metadata: params.metadata,
    ...(mode === 'subscription' && {
      subscription_data: { metadata: params.metadata },
    }),
  };
}
