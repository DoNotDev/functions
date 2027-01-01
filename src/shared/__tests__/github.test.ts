/**
 * @fileoverview `GitHubApiService`: an answer without a body is a success, a refused call throws,
 * and only a 404 reads as "not a member".
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import { GitHubApiService } from '../github';

const api = new GitHubApiService({ accessToken: 'token' });

/** Answers the next GitHub call. */
function answer(status: number, body?: unknown, headers?: Record<string, string>): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(body === undefined ? null : JSON.stringify(body), { status, headers }))
  );
}

afterEach(() => vi.unstubAllGlobals());

describe('GitHubApiService', () => {
  it('reads a 204 as a success', async () => {
    answer(204);
    await expect(api.removeCollaborator('acme', 'repo', 'ada')).resolves.toBe(true);
    await expect(api.isCollaborator('acme', 'repo', 'ada')).resolves.toBe(true);
  });

  it('reads a 404 as not a member', async () => {
    answer(404, { message: 'Not Found' });
    await expect(api.isCollaborator('acme', 'repo', 'ada')).resolves.toBe(false);
    await expect(api.isTeamMember('acme', 'team', 'ada')).resolves.toBe(false);
  });

  it('throws when GitHub refuses a write', async () => {
    answer(403, { message: 'Must have admin rights' });
    await expect(api.addCollaborator({ owner: 'acme', repo: 'repo', username: 'ada' })).rejects.toMatchObject({
      code: 'permission-denied',
    });
    await expect(api.removeTeamMember('acme', 'team', 'ada')).rejects.toMatchObject({ code: 'permission-denied' });
  });

  it('throws when a membership cannot be checked', async () => {
    answer(500);
    await expect(api.isTeamMember('acme', 'team', 'ada')).rejects.toMatchObject({ code: 'unavailable' });
    answer(403, { message: 'API rate limit exceeded' }, { 'x-ratelimit-remaining': '0' });
    await expect(api.isCollaborator('acme', 'repo', 'ada')).rejects.toMatchObject({ code: 'unavailable' });
  });
});
