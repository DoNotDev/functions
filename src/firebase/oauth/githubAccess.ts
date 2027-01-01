/**
 * @fileoverview GitHub access Firebase functions
 * @description Callables that grant, revoke and check access to a GitHub repository. Admin only:
 * they act with the app's GitHub token, on the user the admin names.
 *
 * @version 0.2.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */

import type { CallableFunction } from 'firebase-functions/v2/https';

import {
  grantGitHubAccessSchema,
  revokeGitHubAccessSchema,
  checkGitHubAccessSchema,
  type GrantGitHubAccessRequest,
  type RevokeGitHubAccessRequest,
  type CheckGitHubAccessRequest,
} from '@donotdev/core/server';

import {
  checkRepositoryAccess,
  grantRepositoryAccess,
  revokeRepositoryAccess,
} from '../../shared/oauth/githubAccess.js';
import { createBaseFunction } from '../baseFunction.js';
import { AUTH_CONFIG } from '../config/constants.js';
import { githubPersonalAccessToken } from '../config/secrets.js';
import { firebaseAuthProvider } from '../helpers/authProvider.js';

const OAUTH_CONFIG = {
  ...AUTH_CONFIG,
  secrets: [githubPersonalAccessToken],
};

/**
 * Grants a GitHub user access to a repository. Admin only.
 *
 * @version 0.2.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
export const grantGitHubAccess: CallableFunction<
  GrantGitHubAccessRequest,
  Promise<unknown>
> = createBaseFunction(
  OAUTH_CONFIG,
  grantGitHubAccessSchema,
  'grant_github_access',
  (data) =>
    grantRepositoryAccess(data, githubPersonalAccessToken.value(), firebaseAuthProvider),
  'admin'
);

/**
 * Revokes a GitHub user's access to a repository. Admin only.
 *
 * @version 0.2.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
export const revokeGitHubAccess: CallableFunction<
  RevokeGitHubAccessRequest,
  Promise<unknown>
> = createBaseFunction(
  OAUTH_CONFIG,
  revokeGitHubAccessSchema,
  'revoke_github_access',
  (data) =>
    revokeRepositoryAccess(data, githubPersonalAccessToken.value(), firebaseAuthProvider),
  'admin'
);

/**
 * Checks a GitHub user's access to a repository. Admin only.
 *
 * @version 0.2.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
export const checkGitHubAccess: CallableFunction<
  CheckGitHubAccessRequest,
  Promise<unknown>
> = createBaseFunction(
  OAUTH_CONFIG,
  checkGitHubAccessSchema,
  'check_github_access',
  (data) =>
    checkRepositoryAccess(data, githubPersonalAccessToken.value(), firebaseAuthProvider),
  'admin'
);
