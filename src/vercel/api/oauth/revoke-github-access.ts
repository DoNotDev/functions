/**
 * @fileoverview Revoke GitHub access API handler
 * @description Vercel API route that revokes access to a GitHub repository. Admin only: it acts with the app's GitHub token,
 * on the user the admin names.
 *
 * @version 0.2.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */

import { revokeGitHubAccessSchema } from '@donotdev/core/server';

import { firebaseAuthProvider } from '../../../firebase/helpers/authProvider.js';
import { requireEnv } from '../../../shared/env.js';
import { revokeRepositoryAccess } from '../../../shared/oauth/githubAccess.js';
import { assertAdmin } from '../../../shared/utils/internal/auth.js';
import { createVercelBaseFunction } from '../../baseFunction.js';

/**
 * Revokes a GitHub user's access to a repository. Admin only.
 *
 * @version 0.2.0
 * @since 0.0.1
 */
const revokeGitHubAccess = createVercelBaseFunction(
  'POST',
  revokeGitHubAccessSchema,
  'revoke_github_access',
  async (_req, res, data, { uid }) => {
    await assertAdmin(uid);
    return res
      .status(200)
      .json(
        await revokeRepositoryAccess(
          data,
          requireEnv('GITHUB_PERSONAL_ACCESS_TOKEN'),
          firebaseAuthProvider
        )
      );
  }
);

export default revokeGitHubAccess;
