/**
 * @fileoverview Refresh subscription status Firebase function
 * @description Firebase callable function for refreshing user subscription status
 *
 * @version 0.2.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */

import type * as v from 'valibot';

import type { RefreshSubscriptionRequest } from '@donotdev/core/server';

import { refreshUserSubscription } from '../../shared/billing/helpers/subscriptionManagement.js';
import { subscriptionRequestSchema } from '../../shared/billing/subscriptionRequests.js';
import { createBaseFunction } from '../baseFunction.js';
import { STRIPE_CONFIG } from '../config/constants.js';
import { stripeSecretKey } from '../config/secrets.js';
import { firebaseAuthProvider } from '../helpers/authProvider.js';

/**
 * Stripe options plus the secrets this function reads (bound at deploy):
 * `stripe` and `validateStripeEnvironment` read `process.env.STRIPE_SECRET_KEY`,
 * which Cloud Run sets only for a declared secret.
 */
const REFRESH_SUBSCRIPTION_CONFIG = {
  ...STRIPE_CONFIG,
  secrets: [stripeSecretKey],
};

/**
 * Read the caller's subscription from Stripe and write its state to their claims.
 * Declares the `STRIPE_SECRET_KEY` secret, so the deploy binds it to this function.
 *
 * @param customSchema - Optional request body schema (default: `{ userId?: string }`)
 *
 * @version 0.2.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
export const refreshSubscriptionStatus = (
  customSchema?: v.BaseSchema<
    unknown,
    RefreshSubscriptionRequest,
    v.BaseIssue<unknown>
  >
) =>
  createBaseFunction(
    REFRESH_SUBSCRIPTION_CONFIG,
    customSchema || subscriptionRequestSchema,
    'refresh_subscription_status',
    async (_data, { uid }) => refreshUserSubscription(uid, firebaseAuthProvider)
  );
