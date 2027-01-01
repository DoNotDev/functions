/**
 * @fileoverview Vercel Change Plan Handler
 * @description Next.js API route wrapper for changePlan
 *
 * @version 0.2.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */

import type { StripeBackConfig } from '@donotdev/core/server';

import { firebaseAuthProvider } from '../../../firebase/helpers/authProvider.js';
import { changeUserPlan } from '../../../shared/billing/helpers/subscriptionManagement.js';
import { changePlanRequestSchema } from '../../../shared/billing/subscriptionRequests.js';
import { createVercelBaseFunction } from '../../baseFunction.js';

/**
 * Move the caller's subscription to another plan of `billingConfig`. Firebase backend only.
 *
 * @version 0.2.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
const changePlan = (billingConfig: StripeBackConfig) =>
  createVercelBaseFunction(
    'POST',
    changePlanRequestSchema,
    'change_plan',
    async (_req, res, { newPriceId, billingConfigKey }, { uid }) =>
      res
        .status(200)
        .json(
          await changeUserPlan(
            uid,
            newPriceId,
            billingConfigKey,
            billingConfig,
            firebaseAuthProvider
          )
        )
  );

export default changePlan;
