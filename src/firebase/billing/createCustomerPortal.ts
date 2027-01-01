/**
 * @fileoverview Create Customer Portal Function
 * @description Generates Stripe Customer Portal URL for payment method management
 *
 * @version 0.2.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */

import type { CallableFunction } from 'firebase-functions/v2/https';

import { openCustomerPortal } from '../../shared/billing/helpers/subscriptionManagement.js';
import { initStripe } from '../../shared/billing/stripeClient.js';
import { customerPortalRequestSchema } from '../../shared/billing/subscriptionRequests.js';
import type { CustomerPortalRequest } from '../../shared/billing/subscriptionRequests.js';
import { createBaseFunction } from '../baseFunction.js';
import { STRIPE_CONFIG } from '../config/constants.js';
import { stripeSecretKey } from '../config/secrets.js';
import { firebaseAuthProvider } from '../helpers/authProvider.js';

/** Stripe options plus the secrets this function reads (bound at deploy). */
const CUSTOMER_PORTAL_CONFIG = { ...STRIPE_CONFIG, secrets: [stripeSecretKey] };

/** The claims that name the caller's Stripe customer. */
interface CustomerClaims {
  subscription?: { customerId?: string };
  stripeCustomerId?: string;
}

/**
 * Create the Stripe Customer Portal callable. The customer is the one of the caller's
 * subscription, else the `stripeCustomerId` claim.
 * Declares the `STRIPE_SECRET_KEY` secret, so the deploy binds it to this function.
 *
 * @version 0.2.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
export function createCustomerPortal(): CallableFunction<
  CustomerPortalRequest,
  Promise<{ url: string }>
> {
  return createBaseFunction<CustomerPortalRequest, { url: string }>(
    CUSTOMER_PORTAL_CONFIG,
    customerPortalRequestSchema,
    'create_customer_portal',
    async ({ returnUrl }, { uid }) => {
      initStripe(stripeSecretKey.value());
      const { customClaims } = await firebaseAuthProvider.getUser(uid);
      const claims = (customClaims ?? {}) as CustomerClaims;
      return openCustomerPortal(
        claims.subscription?.customerId || claims.stripeCustomerId,
        returnUrl,
        '/dashboard'
      );
    }
  );
}
