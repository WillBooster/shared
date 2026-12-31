import type { Octokit } from '@octokit/core';
import { withRetry } from '@willbooster/shared-lib/src';
import { z } from 'zod';

import { logger } from '../logger.js';
import type { PackageConfig } from '../packageConfig.js';
import { getOctokit, hasGitHubToken, isGitHubPermissionOrVisibilityError } from '../utils/githubUtil.js';

const publicRepositorySchema = z.object({ private: z.literal(false) });
const activeRepositorySchema = z.object({ archived: z.literal(false) });
const enabledSchema = z.object({ status: z.literal('enabled') });
const secretProtectionEnabledSchema = z.object({
  security_and_analysis: z.object({
    secret_scanning: enabledSchema,
    secret_scanning_push_protection: enabledSchema,
  }),
});

export async function setupGitHubSettings(config: PackageConfig): Promise<void> {
  await logger.bestEffortFunction('setupGitHubSettings', async () => {
    const { repoAuthor: owner, repoName: repo } = config;
    if (!owner || !repo) return;
    if (!config.isWillBoosterRepo) return;
    if (!hasGitHubToken()) return;

    const octokit = getOctokit();
    const updatedRepository = await updateRepositorySettings(octokit, owner, repo);

    if (config.isPublicRepo) await enableSecretProtection(octokit, owner, repo, updatedRepository);
    await enableDependabotAlerts(octokit, owner, repo, updatedRepository);

    try {
      await withRetry(() => disableDiscussions(octokit, owner, repo), {
        shouldRetry: (error) => !isGitHubSettingsError(error),
      });
    } catch (error) {
      if (!isGitHubSettingsError(error)) throw error;
      console.warn('Skip disabling GitHub Discussions due to:', (error as Error | undefined)?.stack ?? error);
    }
  });
}

/** Returns the repository as GitHub reports it after the update, or undefined when the update failed. */
async function updateRepositorySettings(octokit: Octokit, owner: string, repo: string): Promise<unknown> {
  try {
    // Repository settings need administration permission, unlike file generation.
    const response = await withRetry(
      () =>
        octokit.request('PATCH /repos/{owner}/{repo}', {
          owner,
          repo,
          allow_auto_merge: true,
          allow_merge_commit: false,
          allow_squash_merge: true,
          allow_rebase_merge: false,
          allow_update_branch: true,
          delete_branch_on_merge: true,
          has_wiki: false,
          has_projects: false,
          squash_merge_commit_title: 'PR_TITLE',
          squash_merge_commit_message: 'BLANK',
          headers: {
            'X-GitHub-Api-Version': '2022-11-28',
          },
        }),
      {
        shouldRetry: (error) => !isGitHubPermissionOrVisibilityError(error),
      }
    );
    return response.data;
  } catch (error) {
    // Local wbfy runs often have push permission without admin permission.
    console.warn('Skip updating repository settings due to:', (error as Error | undefined)?.stack ?? error);
    return undefined;
  }
}

function isSecretProtectionEnabled(repository: unknown): boolean {
  return secretProtectionEnabledSchema.safeParse(repository).success;
}

async function enableSecretProtection(
  octokit: Octokit,
  owner: string,
  repo: string,
  currentRepository: unknown
): Promise<void> {
  const warningPrefix = `Failed to enable secret scanning and push protection of ${owner}/${repo}:`;
  // GitHub charges for these features on private and internal repositories (both reported as private), and the
  // visibility may have changed since the config was read.
  if (!publicRepositorySchema.safeParse(currentRepository).success) {
    console.warn(warningPrefix, 'the response to the repository settings update did not confirm that it is public.');
    return;
  }
  if (isSecretProtectionEnabled(currentRepository)) return;

  try {
    const response = await withRetry(
      () =>
        octokit.request('PATCH /repos/{owner}/{repo}', {
          owner,
          repo,
          security_and_analysis: {
            secret_scanning: { status: 'enabled' },
            secret_scanning_push_protection: { status: 'enabled' },
          },
          headers: {
            'X-GitHub-Api-Version': '2022-11-28',
          },
        }),
      {
        shouldRetry: (error) => !isGitHubRefusal(error),
      }
    );
    if (!isSecretProtectionEnabled(response.data)) {
      console.warn(warningPrefix, 'GitHub accepted the request but does not report both as enabled.');
    }
  } catch (error) {
    console.warn(warningPrefix, error instanceof Error ? error.message : error);
  }
}

/** Free for private repositories too. `automated-security-fixes` stays as it is because Renovate makes the fixes. */
async function enableDependabotAlerts(
  octokit: Octokit,
  owner: string,
  repo: string,
  currentRepository: unknown
): Promise<void> {
  const warningPrefix = `Failed to enable Dependabot alerts of ${owner}/${repo}:`;
  if (!activeRepositorySchema.safeParse(currentRepository).success) {
    console.warn(
      warningPrefix,
      'the response to the repository settings update did not confirm that it is not archived.'
    );
    return;
  }

  const requestAlerts = (method: 'GET' | 'PUT'): Promise<unknown> =>
    withRetry(
      () =>
        octokit.request(`${method} /repos/{owner}/{repo}/vulnerability-alerts`, {
          owner,
          repo,
          headers: {
            'X-GitHub-Api-Version': '2022-11-28',
          },
        }),
      { shouldRetry: (error) => !isGitHubRefusal(error) }
    );
  try {
    try {
      await requestAlerts('GET');
    } catch (error) {
      // GitHub answers 404 when the alerts are disabled.
      if ((error as { status?: number }).status !== 404) throw error;
      await requestAlerts('PUT');
    }
  } catch (error) {
    console.warn(warningPrefix, error instanceof Error ? error.message : error);
  }
}

/** GitHub answers 422 when a policy or the repository's state forbids the change. */
function isGitHubRefusal(error: unknown): boolean {
  return isGitHubPermissionOrVisibilityError(error) || (error as { status?: number }).status === 422;
}

async function disableDiscussions(octokit: Octokit, owner: string, repo: string): Promise<void> {
  const repositoryResponse = await octokit.graphql<{ repository?: { id?: string } }>(
    `query($owner: String!, $repo: String!) {
      repository(owner: $owner, name: $repo) { id }
    }`,
    { owner, repo }
  );
  const repositoryId = repositoryResponse.repository?.id;
  if (!repositoryId) return;
  await octokit.graphql(
    `mutation($input: UpdateRepositoryInput!) {
      updateRepository(input: $input) { repository { id } }
    }`,
    { input: { repositoryId, hasDiscussionsEnabled: false } }
  );
}

function isGitHubSettingsError(error: unknown): boolean {
  if (isGitHubPermissionOrVisibilityError(error)) return true;
  if (!error || typeof error !== 'object' || !('errors' in error) || !Array.isArray(error.errors)) return false;
  return error.errors.some(
    (graphqlError: unknown) =>
      !!graphqlError &&
      typeof graphqlError === 'object' &&
      'type' in graphqlError &&
      ['FORBIDDEN', 'INSUFFICIENT_SCOPES', 'NOT_FOUND'].includes(graphqlError.type as string)
  );
}
