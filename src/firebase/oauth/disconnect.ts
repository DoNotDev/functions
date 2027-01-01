/**
 * @fileoverview OAuth disconnect Firebase function
 * @description Firebase callable function for disconnecting OAuth providers
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */

import { onCall, HttpsError } from 'firebase-functions/v2/https';
import type { CallableFunction } from 'firebase-functions/v2/https';

import type { OAuthPartnerId, OAuthPurpose } from '@donotdev/core/server';
import { getFirebaseAdminFirestore } from '@donotdev/firebase/server';

import { callableError } from './callableError.js';
import { defineOAuthProviderSecrets } from './providerSecrets.js';
import { revokeProviderTokens } from '../../shared/oauth/revokeToken.js';
import { assertAuthenticated } from '../../shared/utils/internal/auth.js';

interface DisconnectRequest {
  provider: OAuthPartnerId;
  purpose: OAuthPurpose;
}

/**
 * Disconnect a provider: revoke the token at the provider, then delete the
 * stored connection, also when the revocation fails (`revocationFailed`).
 */
async function disconnectHandler(
  authUid: string | undefined,
  { provider, purpose }: DisconnectRequest
): Promise<{ success: boolean; revocationFailed?: boolean }> {
  const uid = assertAuthenticated(authUid);

  try {
    const connectionRef = getFirebaseAdminFirestore()
      .collection('oauth_connections')
      .where('userId', '==', uid)
      .where('provider', '==', provider)
      .where('purpose', '==', purpose);

    const snapshot = await connectionRef.get();

    if (snapshot.empty) {
      throw new HttpsError('not-found', 'Connection not found');
    }

    const connectionDoc = snapshot.docs[0];
    if (!connectionDoc) {
      throw new HttpsError('not-found', 'Connection not found');
    }

    const revocationFailed = await revokeProviderTokens(
      provider,
      connectionDoc.data()?.credentials ?? {}
    );

    await connectionDoc.ref.delete();

    return revocationFailed
      ? { success: true, revocationFailed }
      : { success: true };
  } catch (error) {
    console.error(`Error disconnecting ${provider}:`, error);
    throw callableError(error, 'Failed to disconnect');
  }
}

/**
 * Disconnect a provider, with no client secret bound: only providers that
 * revoke without one are revoked. Use `createDisconnect` for the others.
 *
 * @version 0.2.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
export const disconnect = onCall<DisconnectRequest>((request) =>
  disconnectHandler(request.auth?.uid, request.data)
);

/**
 * Create the disconnect callable that can revoke at providers asking for a
 * client secret: it declares `${PROVIDER}_CLIENT_SECRET` for each listed one
 * (bound at deploy). `${PROVIDER}_CLIENT_ID` stays plain config in functions/.env.
 *
 * @param providers - OAuth partner ids from `OAUTH_PARTNERS` (at least one)
 * @returns The `disconnect` callable
 * @throws Error when `providers` is empty or lists an unknown provider
 *
 * @example
 * ```typescript
 * export const disconnect = createDisconnect(['github']);
 * ```
 *
 * @version 0.1.0
 * @since 0.5.3
 */
export function createDisconnect(
  providers: readonly OAuthPartnerId[]
): CallableFunction<DisconnectRequest, ReturnType<typeof disconnectHandler>> {
  const { secrets } = defineOAuthProviderSecrets(providers, 'createDisconnect');
  return onCall<DisconnectRequest>({ secrets }, (request) =>
    disconnectHandler(request.auth?.uid, request.data)
  );
}
