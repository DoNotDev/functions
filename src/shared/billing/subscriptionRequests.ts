/**
 * @fileoverview Request bodies of the subscription functions
 * @description One set of schemas for the Firebase, Vercel and Supabase handlers of cancel,
 * change plan, customer portal and refresh. The user is the caller of the verified token, so
 * `userId` is optional. Internal: not re-exported from any package entry.
 *
 * @version 0.1.0
 * @since 0.5.3
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

const optionalUserId = v.optional(
  v.pipe(v.string(), v.minLength(1, 'User ID is required'))
);

/** Body of cancel and refresh: nothing but the optional user. */
export const subscriptionRequestSchema = v.object({ userId: optionalUserId });

/** Body of a plan change. */
export const changePlanRequestSchema = v.object({
  userId: optionalUserId,
  newPriceId: v.pipe(v.string(), v.minLength(1, 'Price ID is required')),
  billingConfigKey: v.pipe(
    v.string(),
    v.minLength(1, 'Billing config key is required')
  ),
});

/** A validated {@link changePlanRequestSchema} body. */
export type ChangePlanRequest = v.InferOutput<typeof changePlanRequestSchema>;

/** Body of the customer portal request. */
export const customerPortalRequestSchema = v.object({
  userId: optionalUserId,
  returnUrl: v.optional(v.pipe(v.string(), v.url())),
});

/** A validated {@link customerPortalRequestSchema} body. */
export type CustomerPortalRequest = v.InferOutput<
  typeof customerPortalRequestSchema
>;
