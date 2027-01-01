/**
 * @fileoverview Vercel Customer Portal Handler
 * @description Next.js API route wrapper for createCustomerPortal
 *
 * @version 0.2.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */

import { firebaseAuthProvider } from '../../../firebase/helpers/authProvider.js';
import { openCustomerPortal } from '../../../shared/billing/helpers/subscriptionManagement.js';
import { customerPortalRequestSchema } from '../../../shared/billing/subscriptionRequests.js';
import { createVercelBaseFunction } from '../../baseFunction.js';

/**
 * Open the caller's Stripe Customer Portal. Firebase backend only.
 *
 * @version 0.2.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
const createCustomerPortal = () =>
  createVercelBaseFunction(
    'POST',
    customerPortalRequestSchema,
    'create_customer_portal',
    async (_req, res, { returnUrl }, { uid }) => {
      const { customClaims } = await firebaseAuthProvider.getUser(uid);
      const subscription = customClaims?.subscription as
        { customerId?: string } | undefined;
      return res
        .status(200)
        .json(
          await openCustomerPortal(
            subscription?.customerId,
            returnUrl,
            '/billing'
          )
        );
    }
  );

export default createCustomerPortal;
