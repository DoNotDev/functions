/**
 * @fileoverview Remove custom claims API handler
 * @description Vercel API route for removing custom user claims
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */

import type { NextApiRequest, NextApiResponse } from 'next';
import * as v from 'valibot';

import { DoNotDevError } from '../../../shared/errorHandling.js';
import { verifyAuthToken } from '../../../shared/utils/internal/auth.js';
import { assertNoProtectedClaims } from '../../../shared/utils/internal/claims.js';
import { answerError } from '../../errorResponse.js';

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse
) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const uid = await verifyAuthToken(req);
    const { claimsToRemove } = req.body ?? {};

    const { success, output } = v.safeParse(
      v.array(v.string()),
      claimsToRemove
    );
    if (!success) {
      throw new DoNotDevError(
        'claimsToRemove must be an array of strings',
        'invalid-argument'
      );
    }
    assertNoProtectedClaims(output, 'removed');

    const { getFirebaseAdminAuth } = await import('@donotdev/firebase/server');
    const user = await getFirebaseAdminAuth().getUser(uid);
    const currentClaims = user.customClaims || {};

    const updatedClaims = { ...currentClaims };
    output.forEach((claim) => {
      delete updatedClaims[claim];
    });

    await getFirebaseAdminAuth().setCustomUserClaims(uid, updatedClaims);

    return res.status(200).json({ success: true, customClaims: updatedClaims });
  } catch (error) {
    return answerError(res, error);
  }
}
