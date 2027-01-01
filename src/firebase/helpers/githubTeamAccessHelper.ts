/**
 * @fileoverview GitHub Team Access Helper Functions
 * @description Helper functions for managing GitHub team memberships
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */

import { logger } from 'firebase-functions/v2';

import { getErrorMessage } from '@donotdev/core/server';
import { getFirebaseAdminAuth } from '@donotdev/firebase/server';

import { handleError } from '../../shared/errorHandling.js';
import { GitHubApiService } from '../../shared/index.js';

/**
 * Grant GitHub team access to a user (helper function)
 * Can be called directly from other functions
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
export async function grantGitHubTeamAccessHelper(
  userId: string,
  githubUsername: string,
  teamConfig: { org: string; team: string },
  role: 'member' | 'maintainer' = 'member'
): Promise<void> {
  try {
    const githubToken = process.env.GITHUB_PERSONAL_ACCESS_TOKEN;
    if (!githubToken) {
      throw new Error('GitHub Personal Access Token not configured');
    }

    const githubApi = new GitHubApiService({ accessToken: githubToken });

    const isAlreadyMember = await githubApi.isTeamMember(
      teamConfig.org,
      teamConfig.team,
      githubUsername
    );

    if (!isAlreadyMember) {
      await githubApi.addTeamMember(
        teamConfig.org,
        teamConfig.team,
        githubUsername,
        role
      );
    }

    const user = await getFirebaseAdminAuth().getUser(userId);
    const currentClaims = user.customClaims || {};

    const updatedClaims = {
      ...currentClaims,
      githubTeamAccess: {
        ...currentClaims.githubTeamAccess,
        [teamConfig.org]: {
          ...currentClaims.githubTeamAccess?.[teamConfig.org],
          [teamConfig.team]: {
            username: githubUsername,
            role,
            grantedAt: new Date().toISOString(),
          },
        },
      },
    };

    await getFirebaseAdminAuth().setCustomUserClaims(userId, updatedClaims);

    logger.info('GitHub team access granted', {
      userId,
      githubUsername,
      teamConfig,
      role,
    });
  } catch (error) {
    logger.error('Failed to grant GitHub team access', {
      userId,
      githubUsername,
      teamConfig,
      error: getErrorMessage(error),
    });
    throw handleError(error);
  }
}

/**
 * Revoke GitHub team access from a user (helper function)
 * Can be called directly from other functions
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
export async function revokeGitHubTeamAccessHelper(
  userId: string,
  githubUsername: string,
  teamConfig: { org: string; team: string }
): Promise<void> {
  try {
    const githubToken = process.env.GITHUB_PERSONAL_ACCESS_TOKEN;
    if (!githubToken) {
      throw new Error('GitHub Personal Access Token not configured');
    }

    const githubApi = new GitHubApiService({ accessToken: githubToken });

    const isMember = await githubApi.isTeamMember(
      teamConfig.org,
      teamConfig.team,
      githubUsername
    );

    if (isMember) {
      await githubApi.removeTeamMember(
        teamConfig.org,
        teamConfig.team,
        githubUsername
      );
    }

    const user = await getFirebaseAdminAuth().getUser(userId);
    const currentClaims = user.customClaims || {};

    if (currentClaims.githubTeamAccess?.[teamConfig.org]?.[teamConfig.team]) {
      const updatedClaims = { ...currentClaims };

      if (updatedClaims.githubTeamAccess[teamConfig.org]) {
        delete updatedClaims.githubTeamAccess[teamConfig.org][teamConfig.team];

        if (
          Object.keys(updatedClaims.githubTeamAccess[teamConfig.org]).length ===
          0
        ) {
          delete updatedClaims.githubTeamAccess[teamConfig.org];
        }
      }

      await getFirebaseAdminAuth().setCustomUserClaims(userId, updatedClaims);
    }

    logger.info('GitHub team access revoked', {
      userId,
      githubUsername,
      teamConfig,
    });
  } catch (error) {
    logger.error('Failed to revoke GitHub team access', {
      userId,
      githubUsername,
      teamConfig,
      error: getErrorMessage(error),
    });
    throw handleError(error);
  }
}

/**
 * Check GitHub team access for a user (helper function)
 * Can be called directly from other functions
 */
export async function checkGitHubTeamAccessHelper(
  userId: string,
  githubUsername: string,
  teamConfig: { org: string; team: string }
): Promise<{
  hasTeamAccess: boolean;
  hasCustomClaimsAccess: boolean;
  accessDetails: unknown;
}> {
  try {
    const githubToken = process.env.GITHUB_PERSONAL_ACCESS_TOKEN;
    if (!githubToken) {
      throw new Error('GitHub Personal Access Token not configured');
    }

    const githubApi = new GitHubApiService({ accessToken: githubToken });

    const hasTeamAccess = await githubApi.isTeamMember(
      teamConfig.org,
      teamConfig.team,
      githubUsername
    );

    const user = await getFirebaseAdminAuth().getUser(userId);
    const currentClaims = user.customClaims || {};
    const teamAccess =
      currentClaims.githubTeamAccess?.[teamConfig.org]?.[teamConfig.team];

    return {
      hasTeamAccess,
      hasCustomClaimsAccess: !!teamAccess,
      accessDetails: teamAccess || null,
    };
  } catch (error) {
    logger.error('Failed to check GitHub team access', {
      userId,
      githubUsername,
      teamConfig,
      error: getErrorMessage(error),
    });
    throw handleError(error);
  }
}
