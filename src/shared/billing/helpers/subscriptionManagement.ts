/**
 * @fileoverview Shared Subscription Management Logic
 * @description Cancel, plan change, refresh and customer portal for every backend.
 *
 * @version 0.2.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */

import type Stripe from 'stripe';

import { validateStripeBackConfig } from '@donotdev/core/server';
import type {
  BillingAuthProvider,
  StripeBackConfig,
  SubscriptionUpdate,
} from '@donotdev/core/server';

import { updateUserSubscription } from './updateUserSubscription.js';
import { readEnv } from '../../env.js';
import { DoNotDevError } from '../../errorHandling.js';
import { assertAppUrl } from '../checkoutValidation.js';
import { stripe, validateStripeEnvironment } from '../stripeClient.js';
import { isOneOf, pinnedSubscriptionPeriod } from '../stripePinned.js';

/** The Stripe statuses the subscription claim keeps; any other is stored as `incomplete`. */
const CLAIM_STATUSES = [
  'active',
  'canceled',
  'past_due',
  'trialing',
  'incomplete',
] as const;

/** The parts of the `subscription` claim the billing functions read. */
export interface SubscriptionClaim {
  subscriptionId?: string;
  customerId?: string;
  tier?: string;
}

/**
 * The `subscription` claim of a user, `{}` when they have none.
 *
 * @param userId - The user
 * @param authProvider - Reads the claims
 *
 * @version 0.1.0
 * @since 0.0.1
 */
export async function readSubscriptionClaim(
  userId: string,
  authProvider: BillingAuthProvider
): Promise<SubscriptionClaim> {
  const { customClaims } = await authProvider.getUser(userId);
  return (customClaims?.subscription as SubscriptionClaim | undefined) ?? {};
}

async function requireSubscription(
  userId: string,
  authProvider: BillingAuthProvider
): Promise<SubscriptionClaim & { subscriptionId: string }> {
  const claim = await readSubscriptionClaim(userId, authProvider);
  if (!claim.subscriptionId) {
    throw new DoNotDevError('No active subscription found', 'not-found');
  }
  return { ...claim, subscriptionId: claim.subscriptionId };
}

function periodEndOf(subscription: Stripe.Subscription): string {
  return new Date(
    pinnedSubscriptionPeriod(subscription).current_period_end * 1000
  ).toISOString();
}

function toSubscriptionUpdate(
  tier: string,
  subscription: Stripe.Subscription
): SubscriptionUpdate {
  return {
    tier,
    status: isOneOf(CLAIM_STATUSES, subscription.status)
      ? subscription.status
      : 'incomplete',
    subscriptionEnd: periodEndOf(subscription),
    cancelAtPeriodEnd: subscription.cancel_at_period_end,
    subscriptionId: subscription.id,
    customerId: subscription.customer as string,
  };
}

/**
 * Cancel user subscription at period end
 *
 * @throws {DoNotDevError} `not-found` when the user has no subscription
 *
 * @version 0.2.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
export async function cancelUserSubscription(
  userId: string,
  authProvider: BillingAuthProvider
): Promise<{ success: boolean; endsAt: string }> {
  validateStripeEnvironment();

  const { subscriptionId, tier } = await requireSubscription(
    userId,
    authProvider
  );
  const subscription = await stripe.subscriptions.update(subscriptionId, {
    cancel_at_period_end: true,
  });
  await updateUserSubscription(
    userId,
    toSubscriptionUpdate(tier || 'free', subscription),
    authProvider
  );

  return { success: true, endsAt: periodEndOf(subscription) };
}

/**
 * Change user subscription plan
 *
 * @throws {DoNotDevError} `invalid-argument` when the plan or its price is not in
 * `billingConfig`, `not-found` when the user has no subscription
 *
 * @version 0.2.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
export async function changeUserPlan(
  userId: string,
  newPriceId: string,
  billingConfigKey: string,
  billingConfig: StripeBackConfig,
  authProvider: BillingAuthProvider
): Promise<{ success: boolean; newTier: string; newPrice: number }> {
  validateStripeEnvironment();
  validateStripeBackConfig(billingConfig);

  const billingItem = billingConfig[billingConfigKey];
  if (!billingItem || billingItem.type !== 'StripeSubscription') {
    throw new DoNotDevError(
      `"${billingConfigKey}" is not a subscription plan`,
      'invalid-argument'
    );
  }
  if (billingItem.priceId !== newPriceId) {
    throw new DoNotDevError(
      `The price does not match the plan "${billingConfigKey}"`,
      'invalid-argument'
    );
  }

  const { subscriptionId } = await requireSubscription(userId, authProvider);
  const current = await stripe.subscriptions.retrieve(subscriptionId);
  const subscription = await stripe.subscriptions.update(subscriptionId, {
    items: [{ id: current.items.data[0]?.id, price: newPriceId }],
    proration_behavior: 'create_prorations',
  });
  await updateUserSubscription(
    userId,
    toSubscriptionUpdate(billingItem.tier, subscription),
    authProvider
  );

  return {
    success: true,
    newTier: billingItem.tier,
    newPrice: billingItem.price,
  };
}

/** What a refresh answers: the state Stripe has now (`status` is Stripe's own value). */
export interface RefreshedSubscription {
  success: boolean;
  userId: string;
  status: Stripe.Subscription.Status;
  currentPeriodEnd: string;
  cancelAtPeriodEnd: boolean;
}

/**
 * Read the user's subscription from Stripe and write its state to the claims. The tier stays
 * the one granted by the webhook or the last plan change.
 *
 * @throws {DoNotDevError} `not-found` when the user has no subscription
 *
 * @version 0.1.0
 * @since 0.5.3
 * @author AMBROISE PARK Consulting
 */
export async function refreshUserSubscription(
  userId: string,
  authProvider: BillingAuthProvider
): Promise<RefreshedSubscription> {
  validateStripeEnvironment();

  const { subscriptionId, tier } = await requireSubscription(
    userId,
    authProvider
  );
  const subscription = await stripe.subscriptions.retrieve(subscriptionId);
  await updateUserSubscription(
    userId,
    toSubscriptionUpdate(tier || 'free', subscription),
    authProvider
  );

  return {
    success: true,
    userId,
    status: subscription.status,
    currentPeriodEnd: periodEndOf(subscription),
    cancelAtPeriodEnd: subscription.cancel_at_period_end,
  };
}

/**
 * Open the Stripe Customer Portal of a customer.
 *
 * @param customerId - Stripe customer, undefined when the user never paid
 * @param returnUrl - Where Stripe sends the user back
 * @param defaultPath - Path on `FRONTEND_URL` used without `returnUrl`
 * @throws {DoNotDevError} `not-found` without a customer, `invalid-argument` when neither
 * `returnUrl` nor `FRONTEND_URL` is set
 *
 * @version 0.1.0
 * @since 0.5.3
 * @author AMBROISE PARK Consulting
 */
export async function openCustomerPortal(
  customerId: string | undefined,
  returnUrl: string | undefined,
  defaultPath: string
): Promise<{ url: string }> {
  validateStripeEnvironment();

  if (!customerId) {
    throw new DoNotDevError(
      'No Stripe customer found: the portal opens after a first payment',
      'not-found'
    );
  }
  const frontendUrl = readEnv('FRONTEND_URL');
  const target =
    returnUrl ?? (frontendUrl ? `${frontendUrl}${defaultPath}` : undefined);
  if (!target) {
    throw new DoNotDevError(
      'returnUrl is required (or set the FRONTEND_URL environment variable)',
      'invalid-argument'
    );
  }

  const { url } = await stripe.billingPortal.sessions.create({
    customer: customerId,
    return_url: target,
  });
  return { url };
}

/**
 * Open the Stripe Customer Portal of a user. `returnUrl` must be on the origin of
 * `FRONTEND_URL`; without it the user comes back to `/billing`.
 *
 * @throws {DoNotDevError} `invalid-argument` for a return URL on another origin, `not-found`
 * when the user has no Stripe customer
 *
 * @version 0.2.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
export async function createCustomerPortalSession(
  userId: string,
  authProvider: BillingAuthProvider,
  returnUrl?: string
): Promise<{ url: string }> {
  if (returnUrl) assertAppUrl(returnUrl, 'return');
  const { customerId } = await readSubscriptionClaim(userId, authProvider);
  return openCustomerPortal(customerId, returnUrl, '/billing');
}
