/**
 * @fileoverview Change Subscription Plan Function
 * @description Upgrades or downgrades user's subscription plan with prorated billing
 *
 * @version 0.2.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */

import type { StripeBackConfig } from '@donotdev/core/server';

import { changeUserPlan } from '../../shared/billing/helpers/subscriptionManagement.js';
import { initStripe } from '../../shared/billing/stripeClient.js';
import { changePlanRequestSchema } from '../../shared/billing/subscriptionRequests.js';
import type { ChangePlanRequest } from '../../shared/billing/subscriptionRequests.js';
import { createBaseFunction } from '../baseFunction.js';
import { STRIPE_CONFIG } from '../config/constants.js';
import { stripeSecretKey } from '../config/secrets.js';
import { firebaseAuthProvider } from '../helpers/authProvider.js';

/** Stripe options plus the secrets this function reads (bound at deploy). */
const CHANGE_PLAN_CONFIG = { ...STRIPE_CONFIG, secrets: [stripeSecretKey] };

/**
 * Move the caller's subscription to another plan of `billingConfig`.
 * Declares the `STRIPE_SECRET_KEY` secret, so the deploy binds it to this function.
 *
 * @version 0.2.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
export function changePlan(billingConfig: StripeBackConfig) {
  return createBaseFunction<
    ChangePlanRequest,
    { success: boolean; newTier: string; newPrice: number }
  >(
    CHANGE_PLAN_CONFIG,
    changePlanRequestSchema,
    'change_plan',
    async ({ newPriceId, billingConfigKey }, { uid }) => {
      initStripe(stripeSecretKey.value());
      return changeUserPlan(
        uid,
        newPriceId,
        billingConfigKey,
        billingConfig,
        firebaseAuthProvider
      );
    }
  );
}
