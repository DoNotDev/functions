/**
 * @fileoverview Stripe webhook handler Firebase function
 * @description Firebase HTTP function for handling Stripe webhook events
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */

import { logger } from 'firebase-functions/v2';
import { onRequest, type Request } from 'firebase-functions/v2/https';
import type { HttpsFunction } from 'firebase-functions/v2/https';

import { getErrorMessage } from '@donotdev/core/server';
import type { StripeBackConfig } from '@donotdev/core/server';

import { createFirestoreIdempotencyStore } from '../../shared/billing/firestoreIdempotency.js';
import { updateUserSubscription } from '../../shared/billing/helpers/updateUserSubscription.js';
import { initStripe, stripe } from '../../shared/billing/stripeClient.js';
import { processWebhook } from '../../shared/billing/webhookHandler.js';
import { handleError } from '../../shared/errorHandling.js';
import { STRIPE_CONFIG } from '../config/constants.js';
import { stripeSecretKey, stripeWebhookSecret } from '../config/secrets.js';
import { firebaseAuthProvider } from '../helpers/authProvider.js';

/** Stripe options plus the secrets the webhook reads (bound at deploy). */
const WEBHOOK_CONFIG = {
  ...STRIPE_CONFIG,
  secrets: [stripeSecretKey, stripeWebhookSecret],
};

/**
 * Read raw body from request stream
 */
async function getRawBody(req: Request): Promise<Buffer> {
  if (req.rawBody && Buffer.isBuffer(req.rawBody)) {
    return req.rawBody;
  }

  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(
      typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer)
    );
  }
  return Buffer.concat(chunks);
}

/**
 * Create the Firebase Stripe webhook (HTTPS function) from the app's back config.
 * Events are stored in Firestore `webhook_idempotency`; any failure answers
 * non-2xx so Stripe retries the event.
 * Declares the `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` secrets, so the
 * deploy binds them to this function.
 *
 * @example
 * ```typescript
 * // functions/src/index.ts
 * import { createStripeWebhook } from '@donotdev/functions/firebase';
 * import { stripeBackConfig } from './config/stripeBackConfig.js';
 *
 * export const stripeWebhook = createStripeWebhook(stripeBackConfig);
 * ```
 *
 * @version 0.2.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
export function createStripeWebhook(
  billingConfig: StripeBackConfig
): HttpsFunction {
  return onRequest(WEBHOOK_CONFIG, async (req, res) => {
    initStripe(stripeSecretKey.value());

    try {
      const sig = req.headers['stripe-signature'];
      if (!sig || Array.isArray(sig)) {
        const error = new Error('No Stripe signature found');
        logger.error('[Webhook] Missing signature', {
          error,
          operation: 'webhook_signature_validation',
        });
        throw handleError(error);
      }

      const webhookSecret = stripeWebhookSecret.value();

      if (!webhookSecret) {
        const error = new Error('STRIPE_WEBHOOK_SECRET not configured');
        logger.error('[Webhook] Missing webhook secret', {
          error,
          operation: 'webhook_configuration',
        });
        throw handleError(error);
      }

      const rawBody = await getRawBody(req);

      if (!rawBody || rawBody.length === 0) {
        const error = new Error('Missing or empty request body');
        logger.error('[Webhook] Invalid body', {
          error,
          operation: 'webhook_raw_body',
        });
        throw handleError(error);
      }

      const result = await processWebhook(
        rawBody,
        sig,
        webhookSecret,
        stripe,
        billingConfig,
        updateUserSubscription,
        firebaseAuthProvider,
        createFirestoreIdempotencyStore()
      );

      logger.info('[Firebase Webhook] Success', result);
      res.status(200).json({ received: true });
    } catch (error) {
      logger.error('[Firebase Webhook] Error', {
        error: getErrorMessage(error),
      });
      throw handleError(error);
    }
  });
}
