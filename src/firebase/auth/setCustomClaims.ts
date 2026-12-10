// packages/functions/src/firebase/auth/setCustomClaims.ts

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
import { createBaseFunction } from '../baseFunction.js';
import { AUTH_CONFIG } from '../config/constants.js';

/**
 * Claim keys that must NEVER be self-assignable — privilege escalation vectors.
 */
const BLOCKED_CLAIM_KEYS = new Set([
  'admin',
  'isAdmin',
  'isSuper',
  'isSuperAdmin',
  'role',
  'roles',
  'permissions',
  'superuser',
  'moderator',
  'staff',
  'elevated',
  'plan',
  'tier',
  'subscription',
]);

const setCustomClaimsSchema = v.object({
  customClaims: v.record(v.string(), v.any()),
  idempotencyKey: v.optional(v.string()),
});

export type SetCustomClaimsRequest = v.InferOutput<
  typeof setCustomClaimsSchema
>;
export type SetCustomClaimsResponse = {
  success: boolean;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- why: exported signature; narrowing it is a breaking change for importers (deferred to a major, any-audit 2026-11-11)
  customClaims: Record<string, any>;
};

export interface SetCustomClaimsOptions {
  /** Explicit allowlist of claim keys users may set on themselves. Required. */
  allowedClaimKeys: string[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- why: accepts schemas of any output type; v.GenericSchema would make InferOutput unknown for callers (breaking)
  customSchema?: v.BaseSchema<unknown, any, v.BaseIssue<unknown>>;
}

/**
 * Business logic for setting custom claims
 * Base function handles: validation, auth, rate limiting, monitoring
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
function createSetCustomClaimsLogic(allowedKeys: Set<string>) {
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

    const disallowedKeys = Object.keys(customClaims).filter(
      (k) => !allowedKeys.has(k)
    );
    if (disallowedKeys.length > 0) {
      throw new Error(`Claim keys not allowed: ${disallowedKeys.join(', ')}`);
    }

    // One claims change per key (header, else body `idempotencyKey`): a retry replays the result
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

        // Merge with existing claims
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
  const allowedKeys = new Set(options.allowedClaimKeys);

  // Fail fast if consumer accidentally allows a privilege key
  for (const key of allowedKeys) {
    if (BLOCKED_CLAIM_KEYS.has(key)) {
      throw new Error(
        `Claim key "${key}" is blocked — it is a privilege-escalation vector and cannot be self-assigned.`
      );
    }
  }

  const schema = options.customSchema || setCustomClaimsSchema;
  return createBaseFunction(
    AUTH_CONFIG,
    schema,
    'set_custom_claims',
    createSetCustomClaimsLogic(allowedKeys)
  );
};
