/**
 * @fileoverview GitHub repository access, shared by Firebase and Vercel
 * @description Grants, revokes and checks a GitHub user's access to a repository with the app's
 * own GitHub token, and records it in the claims of the app user it belongs to. The token
 * reaches every repository of its owner, so the callers are admins only: each platform checks
 * the role before it calls these. Internal: not re-exported from any package entry.
 *
 * @version 0.1.0
 * @since 0.5.3
 * @author AMBROISE PARK Consulting
 */

import type {
  BillingAuthProvider,
  CheckGitHubAccessRequest,
  GrantGitHubAccessRequest,
  RevokeGitHubAccessRequest,
} from '@donotdev/core/server';

import { GitHubApiService } from '../github.js';
import { assertNoProtectedClaims } from '../utils/internal/claims.js';

type AccessByRepo = Record<string, Record<string, unknown> | undefined>;

function recordedAccess(
  claims: Record<string, unknown> | undefined
): AccessByRepo {
  const recorded = claims?.githubAccess;
  return recorded && typeof recorded === 'object'
    ? (recorded as AccessByRepo)
    : {};
}

/**
 * The `githubAccess` claim with one more repository: `{ [owner]: { [repo]: { username,
 * permission, grantedAt } } }`.
 *
 * @param claims - The user's current claims
 * @param access - The repository, who got it, and how
 * @returns The new value of the claim
 *
 * @version 0.1.0
 * @since 0.5.3
 */
export function withRepositoryAccess(
  claims: Record<string, unknown> | undefined,
  access: { owner: string; repo: string; username: string; permission: string }
): AccessByRepo {
  const { owner, repo, username, permission } = access;
  const recorded = recordedAccess(claims);
  return {
    ...recorded,
    [owner]: {
      ...recorded[owner],
      [repo]: { username, permission, grantedAt: new Date().toISOString() },
    },
  };
}

/**
 * Adds a GitHub user to a repository. With `customClaims`, writes them and the access to the
 * claims of `data.userId`; a protected claim is refused before anything is granted.
 *
 * @param data - The validated request
 * @param githubToken - The app's GitHub token
 * @param auth - Claims of the app's users
 * @returns What was granted
 *
 * @version 0.1.0
 * @since 0.5.3
 */
export async function grantRepositoryAccess(
  data: GrantGitHubAccessRequest,
  githubToken: string,
  auth: BillingAuthProvider
) {
  const { userId, githubUsername, repoConfig, permission, customClaims } = data;
  const { owner, repo } = repoConfig;
  if (customClaims) assertNoProtectedClaims(Object.keys(customClaims), 'set');

  await new GitHubApiService({ accessToken: githubToken }).addCollaborator({
    owner,
    repo,
    username: githubUsername,
    permission,
  });

  if (customClaims) {
    const { customClaims: current } = await auth.getUser(userId);
    await auth.setCustomUserClaims(userId, {
      ...current,
      ...customClaims,
      githubAccess: withRepositoryAccess(current, {
        owner,
        repo,
        username: githubUsername,
        permission,
      }),
    });
  }

  return {
    success: true,
    userId,
    githubUsername,
    repoConfig,
    permission,
    message: `Successfully granted ${githubUsername} ${permission} access to ${owner}/${repo}`,
  };
}

/**
 * Removes a GitHub user from a repository, then the access recorded for `data.userId`: a
 * removal GitHub refuses throws and keeps the record.
 *
 * @param data - The validated request
 * @param githubToken - The app's GitHub token
 * @param auth - Claims of the app's users
 * @returns What was revoked
 *
 * @version 0.1.0
 * @since 0.5.3
 */
export async function revokeRepositoryAccess(
  data: RevokeGitHubAccessRequest,
  githubToken: string,
  auth: BillingAuthProvider
) {
  const { userId, githubUsername, repoConfig } = data;
  const { owner, repo } = repoConfig;
  await new GitHubApiService({
    accessToken: githubToken,
  }).removeCollaborator(owner, repo, githubUsername);

  const { customClaims: current } = await auth.getUser(userId);
  const recorded = recordedAccess(current);
  if (recorded[owner]?.[repo]) {
    const { [repo]: _revoked, ...repos } = recorded[owner];
    const { [owner]: _owner, ...owners } = recorded;
    await auth.setCustomUserClaims(userId, {
      ...current,
      githubAccess:
        Object.keys(repos).length > 0 ? { ...owners, [owner]: repos } : owners,
    });
  }

  return {
    success: true,
    userId,
    githubUsername,
    repoConfig,
    message: `Successfully revoked ${githubUsername} access to ${owner}/${repo}`,
  };
}

/**
 * Whether a GitHub user is a collaborator of a repository, and the access recorded for
 * `data.userId`.
 *
 * @param data - The validated request
 * @param githubToken - The app's GitHub token
 * @param auth - Claims of the app's users
 * @returns The access on GitHub and the recorded one
 *
 * @version 0.1.0
 * @since 0.5.3
 */
export async function checkRepositoryAccess(
  data: CheckGitHubAccessRequest,
  githubToken: string,
  auth: BillingAuthProvider
) {
  const { userId, githubUsername, repoConfig } = data;
  const { owner, repo } = repoConfig;
  const hasAccess = await new GitHubApiService({
    accessToken: githubToken,
  }).isCollaborator(owner, repo, githubUsername);
  const { customClaims } = await auth.getUser(userId);
  const access = recordedAccess(customClaims)[owner]?.[repo];

  return {
    success: true,
    userId,
    githubUsername,
    repoConfig,
    hasAccess,
    customClaimsAccess: !!access,
    accessDetails: access || null,
    message: `${githubUsername} ${hasAccess ? 'has' : 'does not have'} access to ${owner}/${repo}`,
  };
}
