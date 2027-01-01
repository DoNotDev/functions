/**
 * @fileoverview The GitHub grant called from server code records the access like the others
 */

import { afterEach, expect, it, vi } from 'vitest';

let claims: Record<string, unknown> = {};
vi.mock('@donotdev/firebase/server', () => ({
  getFirebaseAdminFirestore: () => ({}),
  getFirebaseAdminAuth: () => ({
    getUser: async () => ({ customClaims: claims }),
    setCustomUserClaims: async (_uid: string, next: typeof claims) => {
      claims = next;
    },
  }),
}));

import { GitHubApiService } from '../../../shared/index.js';
import { checkRepositoryAccess } from '../../../shared/oauth/githubAccess.js';
import { grantGitHubAccessHelper } from '../githubAccessHelper.js';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it('REGRESSION: an access the helper grants is the one checkGitHubAccess finds, next to the others', async () => {
  vi.stubEnv('GITHUB_PERSONAL_ACCESS_TOKEN', 'token');
  vi.spyOn(GitHubApiService.prototype, 'isCollaborator').mockResolvedValue(true);
  claims = { role: 'user', githubAccess: true };

  await grantGitHubAccessHelper('u1', 'octo', { owner: 'acme', repo: 'a' }, 'pull', { plan: 'x' });
  await grantGitHubAccessHelper('u1', 'octo', { owner: 'acme', repo: 'b' }, 'push', {});

  expect(claims).toEqual({
    role: 'user',
    plan: 'x',
    githubAccess: {
      acme: {
        a: { username: 'octo', permission: 'pull', grantedAt: expect.any(String) },
        b: { username: 'octo', permission: 'push', grantedAt: expect.any(String) },
      },
    },
  });
  const check = await checkRepositoryAccess(
    { userId: 'u1', githubUsername: 'octo', repoConfig: { owner: 'acme', repo: 'b' } },
    'token',
    { getUser: async () => ({ customClaims: claims }), setCustomUserClaims: async () => {} }
  );
  expect(check.customClaimsAccess).toBe(true);
});
