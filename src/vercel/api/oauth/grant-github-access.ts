/**
 * @fileoverview Grant GitHub access API handler
 * @description Vercel API route that grants access to a GitHub repository. Admin only: it acts with the app's GitHub token,
 * on the user the admin names.
 *
 * @version 0.2.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */

import type * as v from 'valibot';

import {
  grantGitHubAccessSchema,
  type GrantGitHubAccessRequest,
} from '@donotdev/core/server';

import { firebaseAuthProvider } from '../../../firebase/helpers/authProvider.js';
import { requireEnv } from '../../../shared/env.js';
import { grantRepositoryAccess } from '../../../shared/oauth/githubAccess.js';
import { assertAdmin } from '../../../shared/utils/internal/auth.js';
import { createVercelBaseFunction } from '../../baseFunction.js';

/**
 * Creates the route. Admin only.
 *
 * @param customSchema - Request schema that replaces the framework's
 * @returns The Vercel handler
 *
 * @version 0.2.0
 * @since 0.0.1
 */
const grantGitHubAccess = (
  customSchema?: v.BaseSchema<unknown, GrantGitHubAccessRequest, v.BaseIssue<unknown>>
) =>
  createVercelBaseFunction(
    'POST',
    customSchema || grantGitHubAccessSchema,
    'grant_github_access',
    async (_req, res, data, { uid }) => {
      await assertAdmin(uid);
      return res
        .status(200)
        .json(
          await grantRepositoryAccess(
            data,
            requireEnv('GITHUB_PERSONAL_ACCESS_TOKEN'),
            firebaseAuthProvider
          )
        );
    }
  );

export default grantGitHubAccess;
