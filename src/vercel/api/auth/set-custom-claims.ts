/**
 * @fileoverview Set custom claims API handler
 * @description Vercel API route for setting custom user claims
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */

import type { NextApiRequest, NextApiResponse } from 'next';

import { DoNotDevError } from '../../../shared/errorHandling.js';
import { verifyAuthToken } from '../../../shared/utils/internal/auth.js';
import {
  assertClaimsAllowed,
  selfAssignableClaims,
} from '../../../shared/utils/internal/claims.js';
import { answerError } from '../../errorResponse.js';

export interface SetCustomClaimsHandlerOptions {
  /** Explicit allowlist of claim keys users may set on themselves. Required. */
  allowedClaimKeys: string[];
}

/**
 * Factory that returns a set-custom-claims handler scoped to allowed keys.
 * Consumers MUST specify which claim keys are self-assignable.
 */
export function createSetCustomClaimsHandler(
  options: SetCustomClaimsHandlerOptions
) {
  const allowedKeys = selfAssignableClaims(options.allowedClaimKeys);

  return async function handler(req: NextApiRequest, res: NextApiResponse) {
    if (req.method !== 'POST') {
      return res.status(405).json({ error: 'Method not allowed' });
    }

    try {
      const uid = await verifyAuthToken(req);
      const { customClaims } = req.body ?? {};

      if (
        !customClaims ||
        typeof customClaims !== 'object' ||
        Array.isArray(customClaims)
      ) {
        throw new DoNotDevError(
          'customClaims must be an object',
          'invalid-argument'
        );
      }

      assertClaimsAllowed(customClaims, allowedKeys);

      const { getFirebaseAdminAuth } =
        await import('@donotdev/firebase/server');
      const user = await getFirebaseAdminAuth().getUser(uid);
      const currentClaims = user.customClaims || {};

      const updatedClaims = { ...currentClaims, ...customClaims };

      await getFirebaseAdminAuth().setCustomUserClaims(uid, updatedClaims);

      return res
        .status(200)
        .json({ success: true, customClaims: updatedClaims });
    } catch (error) {
      return answerError(res, error);
    }
  };
}
