/**
 * @fileoverview Firebase billing functions barrel exports
 * @description Centralized exports for Firebase billing functions
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */

export { createCheckoutSession } from './createCheckoutSession.js';

export { createStripeWebhook } from './webhookHandler.js';

export * from '../../shared/billing/helpers/index.js';

export {
  createFirestoreIdempotencyStore,
  ReservationLostError,
} from '../../shared/billing/idempotency.js';
export type {
  IdempotencyStore,
  ReservationResult,
} from '../../shared/billing/idempotency.js';

export {
  isFirestoreConfigured,
  isFirestoreAvailable,
} from '../../shared/utils/detectFirestore.js';

export { billingHealth } from './healthCheck.js';

export * from './refreshSubscriptionStatus.js';

export { cancelSubscription } from './cancelSubscription.js';
export { changePlan } from './changePlan.js';
export { createCustomerPortal } from './createCustomerPortal.js';
