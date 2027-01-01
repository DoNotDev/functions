/**
 * @fileoverview Set custom claims Firebase function
 * @description Firebase callable function for setting custom user claims
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */

import type {
  CallableFunction,
  CallableRequest,
} from 'firebase-functions/v2/https';
import * as v from 'valibot';

import { IDEMPOTENCY_KEY_HEADER } from '@donotdev/core/server';
import { getFirebaseAdminAuth } from '@donotdev/firebase/server';

import { firestoreIdempotencyKeys } from '../../shared/idempotency/firestore.js';
import {
  idempotent,
  readIdempotencyKey,
} from '../../shared/idempotency/index.js';
import {
  assertClaimsAllowed,
  selfAssignableClaims,
} from '../../shared/utils/internal/claims.js';
import { createBaseFunction } from '../baseFunction.js';
import { AUTH_CONFIG } from '../config/constants.js';

const setCustomClaimsSchema = v.object({
  customClaims: v.record(v.string(), v.any()),
  idempotencyKey: v.optional(v.string()),
});

export type SetCustomClaimsRequest = v.InferOutput<
  typeof setCustomClaimsSchema
>;
export type SetCustomClaimsResponse = {
  success: boolean;
  customClaims: Record<string, unknown>;
};

export interface SetCustomClaimsOptions {
  /** Explicit allowlist of claim keys users may set on themselves. Required. */
  allowedClaimKeys: string[];
  customSchema?: v.BaseSchema<unknown, SetCustomClaimsRequest, v.BaseIssue<unknown>>;
}

/**
 * Business logic for setting custom claims
 * Base function handles: validation, auth, rate limiting, monitoring
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
function createSetCustomClaimsLogic(allowedKeys: ReadonlySet<string>) {
  return async function setCustomClaimsLogic(
    data: SetCustomClaimsRequest,
    context: {
      uid: string;
      request: CallableRequest<SetCustomClaimsRequest>;
    }
  ) {
    const { customClaims } = data;

    if (!customClaims || typeof customClaims !== 'object') {
      throw new Error('customClaims must be an object');
    }

    assertClaimsAllowed(customClaims, allowedKeys);

    const key = readIdempotencyKey(
      context.request.rawRequest.get(IDEMPOTENCY_KEY_HEADER),
      data
    );
    return idempotent(
      firestoreIdempotencyKeys(),
      {
        caller: context.uid,
        operation: 'set_custom_claims',
        key,
        input: customClaims,
      },
      async () => {
        const user = await getFirebaseAdminAuth().getUser(context.uid);
        const currentClaims = user.customClaims || {};

        const updatedClaims = { ...currentClaims, ...customClaims };

        await getFirebaseAdminAuth().setCustomUserClaims(
          context.uid,
          updatedClaims
        );

        const result = { success: true, customClaims: updatedClaims };

        return result;
      }
    );
  };
}

/**
 * Sets custom claims for a user, restricted to allowed keys.
 * Consumers MUST specify which claim keys are self-assignable.
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
export const setCustomClaims = (
  options: SetCustomClaimsOptions
): CallableFunction<
  SetCustomClaimsRequest,
  Promise<SetCustomClaimsResponse>
> => {
  const allowedKeys = selfAssignableClaims(options.allowedClaimKeys);

  const schema = options.customSchema || setCustomClaimsSchema;
  return createBaseFunction(
    AUTH_CONFIG,
    schema,
    'set_custom_claims',
    createSetCustomClaimsLogic(allowedKeys)
  );
};
