/**
 * @fileoverview Cancel Subscription Function
 * @description Cancels user's subscription at period end (doesn't delete immediately)
 *
 * @version 0.2.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */

import { cancelUserSubscription } from '../../shared/billing/helpers/subscriptionManagement.js';
import { initStripe } from '../../shared/billing/stripeClient.js';
import { subscriptionRequestSchema } from '../../shared/billing/subscriptionRequests.js';
import { createBaseFunction } from '../baseFunction.js';
import { STRIPE_CONFIG } from '../config/constants.js';
import { stripeSecretKey } from '../config/secrets.js';
import { firebaseAuthProvider } from '../helpers/authProvider.js';

/** Stripe options plus the secrets this function reads (bound at deploy). */
const CANCEL_SUBSCRIPTION_CONFIG = {
  ...STRIPE_CONFIG,
  secrets: [stripeSecretKey],
};

/**
 * Cancel the caller's subscription at the end of the paid period.
 * Declares the `STRIPE_SECRET_KEY` secret, so the deploy binds it to this function.
 *
 * @version 0.2.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
export function cancelSubscription() {
  return createBaseFunction(
    CANCEL_SUBSCRIPTION_CONFIG,
    subscriptionRequestSchema,
    'cancel_subscription',
    async (_data, { uid }) => {
      initStripe(stripeSecretKey.value());
      return cancelUserSubscription(uid, firebaseAuthProvider);
    }
  );
}
