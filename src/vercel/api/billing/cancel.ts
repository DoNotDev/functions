/**
 * @fileoverview Vercel Cancel Subscription Handler
 * @description Next.js API route wrapper for cancelSubscription
 *
 * @version 0.2.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */

import { firebaseAuthProvider } from '../../../firebase/helpers/authProvider.js';
import { cancelUserSubscription } from '../../../shared/billing/helpers/subscriptionManagement.js';
import { subscriptionRequestSchema } from '../../../shared/billing/subscriptionRequests.js';
import { createVercelBaseFunction } from '../../baseFunction.js';

/**
 * Cancel the caller's subscription at the end of the paid period. Firebase backend only.
 *
 * @version 0.2.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
const cancelSubscription = () =>
  createVercelBaseFunction(
    'POST',
    subscriptionRequestSchema,
    'cancel_subscription',
    async (_req, res, _data, { uid }) => {
      const { success, endsAt } = await cancelUserSubscription(
        uid,
        firebaseAuthProvider
      );
      return res.status(200).json({ success, cancelAtPeriodEnd: true, endsAt });
    }
  );

export default cancelSubscription;
