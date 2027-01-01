/**
 * @fileoverview Get OAuth connections Firebase function
 * @description Firebase callable function for retrieving user OAuth connections
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */

import { onCall } from 'firebase-functions/v2/https';

import type { OAuthPurpose } from '@donotdev/core/server';
import { getFirebaseAdminFirestore } from '@donotdev/firebase/server';

import { callableError } from './callableError.js';
import { assertAuthenticated } from '../../shared/utils/internal/auth.js';

/**
 * Get a user's OAuth connections
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
export const getConnections = onCall<{ purpose?: OAuthPurpose }>(
  async (request) => {
    const uid = assertAuthenticated(request.auth?.uid);

    const { purpose } = request.data || {};

    try {
      const connectionsRef = getFirebaseAdminFirestore()
        .collection('oauth_connections')
        .where('userId', '==', uid);

      const query = purpose
        ? connectionsRef.where('purpose', '==', purpose)
        : connectionsRef;

      const snapshot = await query.get();

      const connections = snapshot.docs.map((doc) => {
        const data = doc.data();

        const isExpired = data.credentials?.expiresAt
          ? data.credentials.expiresAt < Math.floor(Date.now() / 1000)
          : false;

        return {
          id: doc.id,
          userId: data.userId,
          provider: data.provider,
          purpose: data.purpose,
          connected: !isExpired,
          createdAt: data.createdAt?.toDate?.()
            ? data.createdAt.toDate().toISOString()
            : data.createdAt,
          updatedAt: data.updatedAt?.toDate?.()
            ? data.updatedAt.toDate().toISOString()
            : data.updatedAt,
          lastUsed: data.lastUsed?.toDate?.()
            ? data.lastUsed.toDate().toISOString()
            : data.lastUsed,
          hasCredentials: !isExpired && !!data.credentials,
          profile: data.profile,
        };
      });

      return { connections };
    } catch (error) {
      console.error('Error getting OAuth connections:', error);
      throw callableError(error, 'Failed to get connections');
    }
  }
);
