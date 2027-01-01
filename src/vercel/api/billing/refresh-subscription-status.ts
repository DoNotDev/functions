/**
 * @fileoverview Refresh subscription status API handler
 * @description Vercel API route for refreshing user subscription status
 *
 * @version 0.2.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */

import type * as v from 'valibot';

import type { RefreshSubscriptionRequest } from '@donotdev/core/server';

import { firebaseAuthProvider } from '../../../firebase/helpers/authProvider.js';
import { refreshUserSubscription } from '../../../shared/billing/helpers/subscriptionManagement.js';
import { subscriptionRequestSchema } from '../../../shared/billing/subscriptionRequests.js';
import { createVercelBaseFunction } from '../../baseFunction.js';

/**
 * Vercel API handler factory for refreshing the caller's subscription claims
 * from Stripe. Firebase backend only (reads and writes Firebase Auth custom
 * claims); `firebase-admin` is loaded on the first request.
 * Base function handles validation, auth, rate limiting and monitoring.
 *
 * @param customSchema - Optional request body schema (default: `{ userId?: string }`)
 * @returns Next.js API route handler
 *
 * @example
 * ```typescript
 * import { refreshSubscriptionStatus } from '@donotdev/functions/vercel';
 *
 * export default refreshSubscriptionStatus();
 * ```
 *
 * @version 0.2.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
const refreshSubscriptionStatus = (
  customSchema?: v.BaseSchema<
    unknown,
    RefreshSubscriptionRequest,
    v.BaseIssue<unknown>
  >
) =>
  createVercelBaseFunction(
    'POST',
    customSchema || subscriptionRequestSchema,
    'refresh_subscription_status',
    async (_req, res, _data, { uid }) =>
      res
        .status(200)
        .json(await refreshUserSubscription(uid, firebaseAuthProvider))
  );

export default refreshSubscriptionStatus;
