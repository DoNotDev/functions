/**
 * @fileoverview GitHub API Service for functions
 * @description Server-safe GitHub API utilities for repository management
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */

import * as v from 'valibot';

import { DoNotDevError } from '@donotdev/core/server';
import type { ErrorCode } from '@donotdev/core/server';

/** Configuration for authenticating with the GitHub API. */
export interface GitHubApiConfig {
  accessToken: string;
  baseUrl?: string;
}

/** GitHub user profile returned by the API. */
export interface GitHubUser {
  id: number;
  login: string;
  email: string;
  name?: string;
  avatar_url: string;
}

/** GitHub repository metadata returned by the API. */
export interface GitHubRepository {
  id: number;
  name: string;
  full_name: string;
  private: boolean;
  owner: {
    login: string;
    id: number;
  };
}

/** Request payload for adding a collaborator to a GitHub repository. */
export interface AddCollaboratorRequest {
  owner: string;
  repo: string;
  username: string;
  permission?: 'pull' | 'triage' | 'push' | 'maintain' | 'admin';
}

/** Error response structure from the GitHub API. */
export interface GitHubApiError {
  message: string;
  documentation_url?: string;
  status?: number;
}

/** Error body shape returned by the GitHub API on non-2xx responses (untrusted). */
const GitHubErrorBodySchema = v.object({
  message: v.optional(v.string()),
  documentation_url: v.optional(v.string()),
});

/** Pattern for valid GitHub usernames, org names, repo names, and team slugs */
const SAFE_GITHUB_NAME = /^[a-zA-Z0-9_.-]+$/;

/** Validate a GitHub name (username, owner, repo, team slug) against path injection */
function validateGitHubName(name: string, label: string): void {
  if (!SAFE_GITHUB_NAME.test(name)) {
    throw new Error(
      `Invalid ${label}: must contain only alphanumeric, hyphens, underscores, and dots`
    );
  }
}

/** The error code of a refused GitHub call: 404, busy (429, 5xx, a spent rate limit), or refused. */
function codeOf(response: Response): ErrorCode {
  if (response.status === 404) return 'not-found';
  const limited =
    response.headers.get('x-ratelimit-remaining') === '0' ||
    response.headers.has('retry-after');
  if (response.status === 429 || response.status >= 500 || limited) {
    return 'unavailable';
  }
  return response.status === 422 ? 'invalid-argument' : 'permission-denied';
}

/**
 * GitHub API Service for server-side operations. A call GitHub refuses throws a
 * `DoNotDevError`: `not-found`, `unavailable` (rate limit, GitHub down), `invalid-argument`
 * or `permission-denied`. The `boolean` of a write is always true: a failure never reads as an answer.
 *
 * @version 0.1.0
 * @since 0.0.1
 * @author AMBROISE PARK Consulting
 */
export class GitHubApiService {
  private config: GitHubApiConfig;

  constructor(config: GitHubApiConfig) {
    this.config = {
      baseUrl: 'https://api.github.com',
      ...config,
    };
  }

  /**
   * Get the current authenticated user
   *
   * @version 0.1.0
   * @since 0.0.1
   * @author AMBROISE PARK Consulting
   */
  async getCurrentUser(): Promise<GitHubUser> {
    const response = await this.request<GitHubUser>('/user');
    return response;
  }

  /**
   * Get user repositories
   *
   * @version 0.1.0
   * @since 0.0.1
   * @author AMBROISE PARK Consulting
   */
  async getUserRepositories(username?: string): Promise<GitHubRepository[]> {
    if (username) {
      validateGitHubName(username, 'username');
    }
    const endpoint = username ? `/users/${username}/repos` : '/user/repos';
    const response = await this.request<GitHubRepository[]>(endpoint);
    return response;
  }

  /**
   * Add a collaborator to a repository
   *
   * @version 0.1.0
   * @since 0.0.1
   * @author AMBROISE PARK Consulting
   */
  async addCollaborator(request: AddCollaboratorRequest): Promise<boolean> {
    validateGitHubName(request.owner, 'owner');
    validateGitHubName(request.repo, 'repo');
    validateGitHubName(request.username, 'username');
    await this.request(
      `/repos/${request.owner}/${request.repo}/collaborators/${request.username}`,
      {
        method: 'PUT',
        body: JSON.stringify({
          permission: request.permission || 'push',
        }),
      }
    );
    return true;
  }

  /**
   * Check if a user is a collaborator on a repository
   * Uses GitHub's direct API endpoint for efficiency
   *
   * @version 0.1.0
   * @since 0.0.1
   * @author AMBROISE PARK Consulting
   */
  async isCollaborator(
    owner: string,
    repo: string,
    username: string
  ): Promise<boolean> {
    validateGitHubName(owner, 'owner');
    validateGitHubName(repo, 'repo');
    validateGitHubName(username, 'username');
    return this.exists(`/repos/${owner}/${repo}/collaborators/${username}`);
  }

  /**
   * Remove a collaborator from a repository
   *
   * @version 0.1.0
   * @since 0.0.1
   * @author AMBROISE PARK Consulting
   */
  async removeCollaborator(
    owner: string,
    repo: string,
    username: string
  ): Promise<boolean> {
    validateGitHubName(owner, 'owner');
    validateGitHubName(repo, 'repo');
    validateGitHubName(username, 'username');
    await this.request(`/repos/${owner}/${repo}/collaborators/${username}`, {
      method: 'DELETE',
    });
    return true;
  }

  /**
   * Add a user to an organization team
   *
   * @version 0.1.0
   * @since 0.0.1
   * @author AMBROISE PARK Consulting
   */
  async addTeamMember(
    org: string,
    teamSlug: string,
    username: string,
    role: 'member' | 'maintainer' = 'member'
  ): Promise<boolean> {
    validateGitHubName(org, 'org');
    validateGitHubName(teamSlug, 'teamSlug');
    validateGitHubName(username, 'username');
    await this.request(
      `/orgs/${org}/teams/${teamSlug}/memberships/${username}`,
      {
        method: 'PUT',
        body: JSON.stringify({ role }),
      }
    );
    return true;
  }

  /**
   * Remove a user from an organization team
   *
   * @version 0.1.0
   * @since 0.0.1
   * @author AMBROISE PARK Consulting
   */
  async removeTeamMember(
    org: string,
    teamSlug: string,
    username: string
  ): Promise<boolean> {
    validateGitHubName(org, 'org');
    validateGitHubName(teamSlug, 'teamSlug');
    validateGitHubName(username, 'username');
    await this.request(
      `/orgs/${org}/teams/${teamSlug}/memberships/${username}`,
      {
        method: 'DELETE',
      }
    );
    return true;
  }

  /**
   * Check if a user is a member of an organization team
   *
   * @version 0.1.0
   * @since 0.0.1
   * @author AMBROISE PARK Consulting
   */
  async isTeamMember(
    org: string,
    teamSlug: string,
    username: string
  ): Promise<boolean> {
    validateGitHubName(org, 'org');
    validateGitHubName(teamSlug, 'teamSlug');
    validateGitHubName(username, 'username');
    return this.exists(
      `/orgs/${org}/teams/${teamSlug}/memberships/${username}`
    );
  }

  /** Whether GitHub has the resource: 404 is no, any other refusal throws. */
  private async exists(endpoint: string): Promise<boolean> {
    const response = await this.send(endpoint);
    if (response.status === 404) return false;
    if (!response.ok) throw await this.refusal(response);
    return true;
  }

  /** The body GitHub answers, undefined for an answer without one (204). */
  private async request<T>(
    endpoint: string,
    options: RequestInit = {}
  ): Promise<T> {
    const response = await this.send(endpoint, options);
    if (!response.ok) throw await this.refusal(response);
    if (response.status === 204) return undefined as T;
    return response.json() as Promise<T>;
  }

  private send(endpoint: string, options: RequestInit = {}): Promise<Response> {
    return fetch(`${this.config.baseUrl}${endpoint}`, {
      ...options,
      headers: {
        Authorization: `Bearer ${this.config.accessToken}`,
        Accept: 'application/vnd.github.v3+json',
        'User-Agent': 'DoNotDev-Functions',
        'Content-Type': 'application/json',
        ...options.headers,
      },
    });
  }

  private async refusal(response: Response): Promise<DoNotDevError> {
    const body: unknown = await response.json().catch(() => ({}));
    const parsed = v.safeParse(GitHubErrorBodySchema, body);
    const message =
      (parsed.success && parsed.output.message) ||
      `HTTP ${response.status}: ${response.statusText}`;
    return new DoNotDevError(`GitHub API Error: ${message}`, codeOf(response));
  }
}

/**
 * Create a GitHub API service instance
 */
export function createGitHubApiService(accessToken: string): GitHubApiService {
  return new GitHubApiService({ accessToken });
}
