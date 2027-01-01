/**
 * @fileoverview Stripe webhook handlers for tier items
 * @description StripePayment / StripeSubscription event handlers routed by
 * `processWebhook`: checkout grant (payment_status aware), renewal,
 * cancellation and payment failure.
 *
 * @version 0.2.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */

import type Stripe from 'stripe';

import {
  calculateSubscriptionEndDate,
  SUBSCRIPTION_STATUS,
  SUBSCRIPTION_TIERS,
} from '@donotdev/core/server';
import type {
  BillingAuthProvider,
  StripeBackConfig,
  UpdateSubscriptionFn,
} from '@donotdev/core/server';

import { readSubscriptionClaim } from './helpers/subscriptionManagement.js';
import { handleError } from '../errorHandling.js';
import { logger } from '../logger.js';
import type { OrderSessionEventType } from './orderWebhook.js';
import {
  pinnedInvoiceSubscriptionId,
  pinnedSubscriptionPeriod,
} from './stripePinned.js';

/**
 * Checkout Session event of a StripePayment / StripeSubscription item.
 * Grants only once the payment is settled (Stripe fulfillment guide,
 * https://docs.stripe.com/checkout/fulfillment):
 * - `completed` + `paid` / `no_payment_required` → grant
 * - `completed` + `unpaid` (delayed method, e.g. SEPA debit) → log, wait
 * - `async_payment_succeeded` → grant
 * - `async_payment_failed` → log (nothing was granted)
 * - `expired` → ignored
 *
 * @throws When `payment_status` is not a known value, or when the grant fails
 *
 * @version 0.2.0
 * @since 0.2.0
 * @author AMBROISE PARK Consulting
 */
export async function handleTierCheckoutEvent(
  eventType: OrderSessionEventType,
  session: Stripe.Checkout.Session,
  config: StripeBackConfig,
  updateSubscription: UpdateSubscriptionFn,
  authProvider: BillingAuthProvider | null
): Promise<void> {
  const logContext = {
    sessionId: session.id,
    billingConfigKey: session.metadata?.billingConfigKey,
    userId: session.metadata?.userId,
    paymentStatus: session.payment_status,
  };
  switch (eventType) {
    case 'checkout.session.completed':
      if (session.payment_status === 'unpaid') {
        logger.info('[Webhook] Purchase awaiting async payment', {
          ...logContext,
          operation: 'purchase_payment_pending',
        });
        return;
      }
      if (
        session.payment_status !== 'paid' &&
        session.payment_status !== 'no_payment_required'
      ) {
        throw handleError(
          new Error(
            `Checkout session ${session.id} has unknown payment_status ${String(session.payment_status)}`
          )
        );
      }
      await grantCheckoutPurchase(
        session,
        config,
        updateSubscription,
        authProvider
      );
      return;
    case 'checkout.session.async_payment_succeeded':
      await grantCheckoutPurchase(
        session,
        config,
        updateSubscription,
        authProvider
      );
      return;
    case 'checkout.session.async_payment_failed':
      logger.warn('[Webhook] Async purchase payment failed, nothing granted', {
        ...logContext,
        operation: 'purchase_payment_failed',
      });
      return;
    case 'checkout.session.expired':
      logger.debug('[Webhook] Checkout session expired', logContext);
      return;
  }
}

/**
 * Run an app hook. A hook that throws is logged and never fails the webhook: the subscription
 * state is already written.
 */
async function runHook(
  hookName: string,
  userId: string,
  run: () => Promise<void> | undefined
): Promise<void> {
  try {
    await run();
  } catch (error) {
    logger.error('[Webhook] Hook failed (non-critical)', {
      error: error instanceof Error ? error : new Error(String(error)),
      hookName,
      userId,
      operation: 'hook_execution',
    });
  }
}

/**
 * Grant the tier bought in a paid Checkout Session, then run the item hook.
 * Idempotent: it writes the same subscription state again on a replay.
 */
async function grantCheckoutPurchase(
  session: Stripe.Checkout.Session,
  config: StripeBackConfig,
  updateSubscription: UpdateSubscriptionFn,
  authProvider: BillingAuthProvider | null
): Promise<void> {
  const { userId, billingConfigKey } = session.metadata || {};

  if (!userId || !billingConfigKey) {
    throw handleError(
      new Error(
        `Missing required metadata: userId=${userId}, billingConfigKey=${billingConfigKey}`
      )
    );
  }

  const billingItem = config[billingConfigKey];
  if (!billingItem) {
    throw handleError(
      new Error(`Unknown billing config key: ${billingConfigKey}`)
    );
  }

  logger.info('[Webhook] Processing purchase', {
    userId,
    configKey: billingConfigKey,
    type: billingItem.type,
    operation: 'purchase_processing',
  });

  if (billingItem.type === 'StripePayment') {
    if (!authProvider) {
      throw handleError(
        new Error('Auth provider required for subscription updates')
      );
    }
    await updateSubscription(
      userId,
      {
        tier: billingItem.tier,
        status: SUBSCRIPTION_STATUS.ACTIVE,
        subscriptionEnd: calculateSubscriptionEndDate(billingItem.duration),
        customerId: session.customer as string,
      },
      authProvider
    );

    await runHook('onPurchaseSuccess', userId, () =>
      billingItem.onPurchaseSuccess?.(userId, session.metadata || {})
    );
  }

  if (billingItem.type === 'StripeSubscription') {
    if (!authProvider) {
      throw handleError(
        new Error('Auth provider required for subscription updates')
      );
    }
    await updateSubscription(
      userId,
      {
        tier: billingItem.tier,
        status: SUBSCRIPTION_STATUS.ACTIVE,
        subscriptionEnd: calculateSubscriptionEndDate(billingItem.duration),
        subscriptionId: session.subscription as string,
        customerId: session.customer as string,
      },
      authProvider
    );

    await runHook('onSubscriptionCreated', userId, () =>
      billingItem.onSubscriptionCreated?.(userId, session.metadata || {})
    );
  }

  logger.info('[Webhook] Purchase processed', {
    userId,
    configKey: billingConfigKey,
    operation: 'purchase_processed',
  });
}

/**
 * Handle subscription renewal
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
export async function handleInvoicePaymentSucceeded(
  invoice: Stripe.Invoice,
  config: StripeBackConfig,
  updateSubscription: UpdateSubscriptionFn,
  stripe: Stripe,
  authProvider: BillingAuthProvider | null
): Promise<void> {
  const subscriptionId = pinnedInvoiceSubscriptionId(invoice);
  if (!subscriptionId) return;

  const subscription = await stripe.subscriptions.retrieve(subscriptionId);
  const { userId, billingConfigKey } = subscription.metadata || {};
  if (!userId || !billingConfigKey) {
    logger.error(
      '[Webhook] Subscription metadata missing userId or billingConfigKey',
      {
        subscriptionId,
        hasUserId: !!userId,
        hasBillingConfigKey: !!billingConfigKey,
        operation: 'invoice_payment_succeeded_metadata_missing',
      }
    );
    return;
  }

  const billingItem = config[billingConfigKey];
  if (!billingItem || billingItem.type !== 'StripeSubscription') return;

  if (!authProvider) {
    throw handleError(
      new Error('Auth provider required for subscription updates')
    );
  }
  await updateSubscription(
    userId,
    {
      tier: billingItem.tier,
      status: SUBSCRIPTION_STATUS.ACTIVE,
      subscriptionEnd: calculateSubscriptionEndDate(billingItem.duration),
      subscriptionId: subscriptionId,
      customerId: invoice.customer as string,
    },
    authProvider
  );

  await runHook('onSubscriptionRenewed', userId, () =>
    billingItem.onSubscriptionRenewed?.(userId, subscription.metadata || {})
  );

  logger.info('[Webhook] Subscription renewed', {
    userId,
    billingConfigKey,
    operation: 'subscription_renewed',
  });
}

/**
 * Handle subscription cancellation: back to the free tier, then the item hook. The end of a
 * subscription the user has since replaced (another one, or a one-time purchase) changes nothing.
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
export async function handleSubscriptionDeleted(
  subscription: Stripe.Subscription,
  config: StripeBackConfig,
  updateSubscription: UpdateSubscriptionFn,
  authProvider: BillingAuthProvider | null
): Promise<void> {
  const { userId, billingConfigKey } = subscription.metadata || {};
  if (!userId || !billingConfigKey) return;

  const billingItem = config[billingConfigKey];
  if (!billingItem || billingItem.type !== 'StripeSubscription') return;

  if (!authProvider) {
    throw handleError(
      new Error('Auth provider required for subscription updates')
    );
  }
  const current = await readSubscriptionClaim(userId, authProvider);
  const isReplaced = current.subscriptionId
    ? current.subscriptionId !== subscription.id
    : current.tier !== undefined && current.tier !== SUBSCRIPTION_TIERS.FREE;
  if (isReplaced) {
    logger.info('[Webhook] Replaced subscription ended, nothing changed', {
      userId,
      billingConfigKey,
      subscriptionId: subscription.id,
      operation: 'subscription_cancelled_replaced',
    });
    return;
  }

  await updateSubscription(
    userId,
    {
      tier: SUBSCRIPTION_TIERS.FREE,
      status: SUBSCRIPTION_STATUS.CANCELED,
      subscriptionEnd: new Date(
        pinnedSubscriptionPeriod(subscription).current_period_end * 1000
      ).toISOString(),
      subscriptionId: subscription.id,
      customerId: subscription.customer as string,
    },
    authProvider
  );

  await runHook('onSubscriptionCancelled', userId, () =>
    billingItem.onSubscriptionCancelled?.(userId, subscription.metadata || {})
  );

  logger.info('[Webhook] Subscription cancelled', {
    userId,
    billingConfigKey,
    operation: 'subscription_cancelled',
  });
}

/**
 * The metadata that names the user and the plan of a failed invoice: the invoice's own, else
 * its subscription's (the checkout writes it there, Stripe does not copy it to the invoice).
 */
async function readFailedInvoiceMetadata(
  invoice: Stripe.Invoice,
  stripe: Stripe
): Promise<Stripe.Metadata> {
  const own = invoice.metadata ?? {};
  if (own.userId && own.billingConfigKey) return own;
  const subscriptionId = pinnedInvoiceSubscriptionId(invoice);
  if (!subscriptionId) return own;
  return (await stripe.subscriptions.retrieve(subscriptionId)).metadata;
}

/**
 * Handle payment failure
 *
 * @version 0.2.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
export async function handlePaymentFailed(
  invoice: Stripe.Invoice,
  config: StripeBackConfig,
  stripe: Stripe
): Promise<void> {
  const metadata = await readFailedInvoiceMetadata(invoice, stripe);
  const { userId, billingConfigKey } = metadata;
  if (!userId || !billingConfigKey) {
    logger.warn('[Webhook] Payment failed - missing metadata', {
      invoiceId: invoice.id,
      hasUserId: !!userId,
      hasBillingConfigKey: !!billingConfigKey,
      operation: 'payment_failed_metadata_missing',
    });
    return;
  }

  const billingItem = config[billingConfigKey];
  if (!billingItem) {
    logger.error('[Webhook] Payment failed - unknown billing config', {
      error: new Error(`Unknown billing config key: ${billingConfigKey}`),
      userId,
      billingConfigKey,
      operation: 'payment_failed_unknown_config',
    });
    return;
  }

  if (billingItem.type === 'StripePayment') {
    await runHook('onPurchaseFailure', userId, () =>
      billingItem.onPurchaseFailure?.(userId, metadata)
    );
  }

  if (billingItem.type === 'StripeSubscription') {
    await runHook('onPaymentFailed', userId, () =>
      billingItem.onPaymentFailed?.(userId, metadata)
    );
  }

  logger.warn('[Webhook] Payment failed', {
    userId,
    billingConfigKey,
    operation: 'payment_failed',
  });
}
