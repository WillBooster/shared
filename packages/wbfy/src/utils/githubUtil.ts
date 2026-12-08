import { Octokit } from '@octokit/core';

class GitHubUtil {
  getOrgAndName(urlOrFullName: string): [string, string] {
    const urlWithoutProtocol = urlOrFullName.split(':').at(-1);
    const names = urlWithoutProtocol?.split('/');
    const org = names?.at(-2) ?? '';
    // The dot must be escaped: an unescaped `.` matches ANY character, so `legit` lost its `l` and `e`.
    const name = names?.at(-1)?.replace(/\.git$/u, '') ?? '';
    return [org, name];
  }
}
export const gitHubUtil = new GitHubUtil();

export function isGitHubPermissionOrVisibilityError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const status = (error as { status?: number }).status;
  return status === 401 || status === 403 || status === 404;
}

let authenticatedOctokit: Octokit | undefined;

export function getOctokit(): Octokit {
  authenticatedOctokit ??= new Octokit({ auth: getGitHubToken() });
  return authenticatedOctokit;
}

let anonymousOctokit: Octokit | undefined;

/** A client that sends no credential, for reading what GitHub shows to anyone (e.g. a public repository). */
export function getAnonymousOctokit(): Octokit {
  anonymousOctokit ??= new Octokit();
  return anonymousOctokit;
}

export function hasGitHubToken(): boolean {
  return !!getGitHubToken();
}

function getGitHubToken(): string | undefined {
  // Read only the environment, never a CLI session (`gh auth token`): the caller exports the token,
  // which keeps credential lookups out of this published package.
  return process.env.GH_TOKEN || process.env.GITHUB_TOKEN || undefined;
}
