/**
 * Parses a GitHub repository full name such as `WillBooster/shared`. Returns undefined unless the owner consists of
 * alphanumerics and hyphens and the repository name of alphanumerics, `-`, `_`, and `.` other than `.` and `..`.
 */
export function parseGitHubRepositoryFullName(fullName: string): { owner: string; repo: string } | undefined {
  const match = /^([\dA-Za-z-]+)\/([\w.-]+)$/u.exec(fullName);
  if (!match) return undefined;
  const [, owner, repo] = match as unknown as [string, string, string];
  return repo === '.' || repo === '..' ? undefined : { owner, repo };
}

/**
 * The GitHub organizations whose repositories WillBooster manages: they follow the same conventions, `wbfy` configures
 * them, and each organization hosts its own `reusable-workflows` repository and organization secrets.
 */
export const WILLBOOSTER_ORGANIZATIONS = ['WillBooster', 'WillBoosterLab', 'reviewfixloop'] as const;

export type WillBoosterOrganization = (typeof WILLBOOSTER_ORGANIZATIONS)[number];

/**
 * Returns the canonical spelling of `owner` when it names one of {@link WILLBOOSTER_ORGANIZATIONS}, comparing
 * case-insensitively as GitHub does, or undefined otherwise.
 */
export function findWillBoosterOrganization(owner: string | undefined): WillBoosterOrganization | undefined {
  const normalizedOwner = owner?.toLowerCase();
  return WILLBOOSTER_ORGANIZATIONS.find((organization) => organization.toLowerCase() === normalizedOwner);
}
