/**
 * @fileoverview Billing Health Check
 * @description Comprehensive health check for billing system
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */

import { onRequest } from 'firebase-functions/v2/https';

import { stripe } from '../../shared/billing/stripeClient.js';
import { isFirestoreConfigured } from '../../shared/utils/detectFirestore.js';
import { STRIPE_CONFIG } from '../config/constants.js';
import { stripeSecretKey, stripeWebhookSecret } from '../config/secrets.js';

/**
 * Stripe options plus the secrets the check reads (bound at deploy): it reads
 * them from `process.env`, which Cloud Run sets only for declared secrets.
 */
const HEALTH_CONFIG = {
  ...STRIPE_CONFIG,
  secrets: [stripeSecretKey, stripeWebhookSecret],
};

/**
 * Comprehensive health check for billing system
 * GET /billingHealth
 * Declares the `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` secrets, so the
 * deploy binds them to this function.
 */
export const billingHealth = onRequest(HEALTH_CONFIG, async (req, res) => {
  let overallStatus: 'healthy' | 'degraded' | 'unhealthy' = 'healthy';

  try {
    await stripe.products.list({ limit: 1 });
  } catch {
    overallStatus = 'unhealthy';
  }

  if (!isFirestoreConfigured()) {
    overallStatus = overallStatus === 'healthy' ? 'degraded' : overallStatus;
  }

  const requiredEnvVars = ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET'];
  if (requiredEnvVars.some((v) => !process.env[v])) {
    overallStatus = 'unhealthy';
  }

  const statusCode = overallStatus === 'unhealthy' ? 503 : 200;
  res.status(statusCode).json({
    status: overallStatus,
    timestamp: Date.now(),
  });
});
