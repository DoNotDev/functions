/**
 * @fileoverview GitHub Access Helper Functions
 * @description Helper functions that can be called directly without Firebase Function wrapper
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */

import { logger } from 'firebase-functions/v2';

import {
  getFirebaseAdminAuth,
  getFirebaseAdminFirestore,
} from '@donotdev/firebase/server';

import { handleError } from '../../shared/errorHandling.js';
import { GitHubApiService } from '../../shared/index.js';
import { withRepositoryAccess } from '../../shared/oauth/githubAccess.js';

/**
 * Grant GitHub repository access to a user (helper function)
 * Can be called directly from other functions. With `customClaims`, writes them and records the
 * access in the `githubAccess` claim, as `grantGitHubAccess` does.
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
export async function grantGitHubAccessHelper(
  userId: string,
  githubUsername: string,
  repoConfig: { owner: string; repo: string },
  permission: 'pull' | 'triage' | 'push' | 'maintain' | 'admin' = 'pull',
  customClaims?: Record<string, unknown>
): Promise<void> {
  const githubToken = process.env.GITHUB_PERSONAL_ACCESS_TOKEN;
  if (!githubToken) {
    throw handleError(new Error('GitHub Personal Access Token not configured'));
  }

  const githubApi = new GitHubApiService({ accessToken: githubToken });

  const isAlreadyCollaborator = await githubApi.isCollaborator(
    repoConfig.owner,
    repoConfig.repo,
    githubUsername
  );

  if (!isAlreadyCollaborator) {
    await githubApi.addCollaborator({
      owner: repoConfig.owner,
      repo: repoConfig.repo,
      username: githubUsername,
      permission,
    });
  }

  if (customClaims) {
    const user = await getFirebaseAdminAuth().getUser(userId);
    const currentClaims = user.customClaims || {};

    await getFirebaseAdminAuth().setCustomUserClaims(userId, {
      ...currentClaims,
      ...customClaims,
      githubAccess: withRepositoryAccess(currentClaims, {
        ...repoConfig,
        username: githubUsername,
        permission,
      }),
    });
  }

  if (process.env.SAVE_GITHUB_ACCESS_TO_FIRESTORE === 'true') {
    const db = getFirebaseAdminFirestore();
    await db.collection('githubAccess').doc(userId).set(
      {
        githubUsername,
        repoConfig,
        permission,
        accessGranted: true,
        grantedAt: Date.now(),
      },
      { merge: true }
    );
  }

  logger.info('GitHub repository access granted', {
    userId,
    githubUsername,
    repoConfig,
    permission,
  });
}

/**
 * Get custom claims for a user (helper function)
 * Can be called directly from other functions
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
export async function getCustomClaimsHelper(
  userId: string,
  claimKeys?: string[]
): Promise<Record<string, unknown>> {
  const user = await getFirebaseAdminAuth().getUser(userId);
  const allClaims = user.customClaims || {};

  const requestedClaims = claimKeys
    ? Object.fromEntries(
        claimKeys
          .filter((key) => key in allClaims)
          .map((key) => [key, allClaims[key]])
      )
    : allClaims;

  return requestedClaims;
}

/**
 * Set custom claims for a user (helper function)
 * Can be called directly from other functions. With `merge`, a failed read of the current
 * claims throws and writes nothing: the merge would erase them.
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
export async function setCustomClaimsHelper(
  userId: string,
  claims: Record<string, unknown>,
  merge: boolean = true
): Promise<void> {
  const newClaims = merge
    ? { ...(await getFirebaseAdminAuth().getUser(userId)).customClaims, ...claims }
    : claims;

  await getFirebaseAdminAuth().setCustomUserClaims(userId, newClaims);

  if (process.env.SAVE_CLAIMS_TO_FIRESTORE === 'true') {
    const db = getFirebaseAdminFirestore();
    await db.collection('userClaims').doc(userId).set(
      {
        claims: newClaims,
        updatedAt: new Date().toISOString(),
      },
      { merge: true }
    );
  }

  logger.info('Custom claims updated', {
    userId,
    claimKeys: Object.keys(claims),
  });
}
