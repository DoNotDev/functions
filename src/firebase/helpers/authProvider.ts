/**
 * @fileoverview BillingAuthProvider on Firebase Auth
 * @description User claims for the billing functions, on Firebase and on Vercel with a Firebase
 * backend. `firebase-admin` is an optional peer there, so it is loaded on the first call.
 * Internal: not re-exported from any package entry.
 *
 * @version 0.1.0
 * @since 0.5.3
 * @author AMBROISE PARK Consulting
 */

import type { BillingAuthProvider } from '@donotdev/core/server';

/**
 * Reads and writes the custom claims of Firebase Auth users.
 *
 * @version 0.1.0
 * @since 0.5.3
 */
export const firebaseAuthProvider: BillingAuthProvider = {
  async getUser(userId) {
    const { getFirebaseAdminAuth } = await import('@donotdev/firebase/server');
    const { customClaims } = await getFirebaseAdminAuth().getUser(userId);
    return { customClaims };
  },
  async setCustomUserClaims(userId, claims) {
    const { getFirebaseAdminAuth } = await import('@donotdev/firebase/server');
    await getFirebaseAdminAuth().setCustomUserClaims(userId, claims);
  },
};
