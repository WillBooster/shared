import type { Octokit } from '@octokit/core';
import { withRetry } from '@willbooster/shared-lib/src';
import * as yaml from '@willbooster/yaml';
import { z } from 'zod';

import { isReusableWorkflowsRepo } from '../generators/workflow.js';
import { logger } from '../logger.js';
import type { PackageConfig } from '../packageConfig.js';
import { getOctokit, hasGitHubToken, isGitHubPermissionOrVisibilityError } from '../utils/githubUtil.js';
import { getAdminsTeamId } from '../utils/organizationSetup.js';
import { parseOrgReusableWorkflowCall } from '../utils/orgReusableWorkflowCall.js';

interface RepositoryRulesetPayload {
  name: string;
  target: 'branch';
  enforcement: 'active';
  conditions: {
    ref_name: {
      include: string[];
      exclude: string[];
    };
  };
  rules: (
    | {
        type: 'deletion' | 'non_fast_forward';
      }
    | {
        type: 'required_status_checks';
        parameters: {
          strict_required_status_checks_policy: boolean;
          do_not_enforce_on_create: boolean;
          required_status_checks: {
            context: string;
            integration_id: number;
          }[];
        };
      }
    | {
        type: 'pull_request';
        parameters: {
          required_approving_review_count: number;
          dismiss_stale_reviews_on_push: boolean;
          required_reviewers: [];
          require_code_owner_review: boolean;
          require_last_push_approval: boolean;
          required_review_thread_resolution: boolean;
          allowed_merge_methods: ['squash'];
        };
      }
  )[];
  bypass_actors: {
    actor_id: number;
    actor_type: 'Team';
    bypass_mode: 'pull_request';
  }[];
}

interface RepositoryRulesetSummary {
  id?: number;
  name?: string;
  source_type?: string;
}

const GITHUB_API_VERSION_HEADER = {
  'X-GitHub-Api-Version': '2022-11-28',
} as const;

const GITHUB_ACTIONS_INTEGRATION_ID = 15_368;

const PROTECT_MAIN_RULESET: RepositoryRulesetPayload = {
  name: 'Protect main',
  target: 'branch',
  enforcement: 'active',
  conditions: {
    ref_name: {
      exclude: [],
      include: ['~DEFAULT_BRANCH'],
    },
  },
  rules: [
    {
      type: 'deletion',
    },
    {
      type: 'required_status_checks',
      parameters: {
        strict_required_status_checks_policy: false,
        do_not_enforce_on_create: true,
        required_status_checks: [],
      },
    },
    {
      type: 'non_fast_forward',
    },
    {
      type: 'pull_request',
      parameters: {
        required_approving_review_count: 0,
        dismiss_stale_reviews_on_push: false,
        required_reviewers: [],
        require_code_owner_review: false,
        require_last_push_approval: false,
        required_review_thread_resolution: false,
        allowed_merge_methods: ['squash'],
      },
    },
  ],
  bypass_actors: [],
};

const testWorkflowSchema = z.object({
  jobs: z.record(z.string(), z.object({ if: z.unknown().optional(), uses: z.string().optional() })),
});

export async function setupRepositoryRulesets(config: PackageConfig): Promise<void> {
  await logger.bestEffortFunction('setupRepositoryRulesets', async () => {
    const { repoAuthor: owner, repoName: repo } = config;
    if (!owner || !repo) return;
    const adminsTeamId = getAdminsTeamId(owner);
    if (!adminsTeamId) return;
    // The reusable-workflows repo hosts workflow_call definitions, so the
    // Protect main ruleset would require test/semantic-pr checks that never run there.
    if (isReusableWorkflowsRepo(config.repository)) return;
    if (!hasGitHubToken()) return;

    const octokit = getOctokit();

    try {
      const testWorkflow = await fetchDefaultBranchTestWorkflow(octokit, owner, repo);
      const requiredChecks = listRequiredChecks(config, testWorkflow);
      await upsertProtectMainRuleset(octokit, owner, repo, buildProtectMainRuleset(requiredChecks, adminsTeamId));
    } catch (error) {
      if (!isGitHubPermissionOrVisibilityError(error)) throw error;

      // Repository rulesets require administration permission, which local runs
      // may not have even when file-generation and pushes are allowed.
      console.warn('Skip setupRepositoryRulesets due to:', (error as Error | undefined)?.stack ?? error);
    }
  });
}

/**
 * Not read from the working tree: a job that is not merged yet reports no check on the other pull requests, and
 * requiring it would block all of them.
 */
async function fetchDefaultBranchTestWorkflow(
  octokit: Octokit,
  owner: string,
  repo: string
): Promise<string | undefined> {
  try {
    const response = await withRetry(
      () =>
        octokit.request('GET /repos/{owner}/{repo}/contents/{path}', {
          owner,
          repo,
          path: '.github/workflows/test.yml',
          mediaType: { format: 'raw' },
          headers: GITHUB_API_VERSION_HEADER,
        }),
      { shouldRetry: (error) => !isGitHubPermissionOrVisibilityError(error) }
    );
    return z.string().parse(response.data);
  } catch (error) {
    if ((error as { status?: number }).status === 404) return undefined;
    throw error;
  }
}

function listRequiredChecks(config: PackageConfig, testWorkflow: string | undefined): string[] {
  const checks = [
    'test / test',
    'semantic-pr / semantic-pr',
    // `<caller job id> / <reusable job id>` of the wbfy-generated test-rust.yml.
    ...(config.cargoTomlDirPaths.length > 0 ? ['test-rust / test-rust'] : []),
    ...(testWorkflow === undefined ? [] : listReusableTestChecks(testWorkflow)),
  ];
  return [...new Set(checks)];
}

/** The names of the checks that the jobs calling the reusable `test.yml` report on every pull request. */
export function listReusableTestChecks(testWorkflow: string): string[] {
  const { jobs } = testWorkflowSchema.parse(yaml.parse(testWorkflow));
  return (
    Object.entries(jobs)
      // GitHub reports no `<job> / test` for a caller whose `if` is false, so a pull request would wait for it forever.
      .filter(([, job]) => job.if === undefined && parseOrgReusableWorkflowCall(job.uses)?.workflowName === 'test')
      .map(([jobId]) => `${jobId} / test`)
  );
}

function buildProtectMainRuleset(requiredChecks: string[], adminsTeamId: number): RepositoryRulesetPayload {
  const ruleset = structuredClone(PROTECT_MAIN_RULESET);
  ruleset.bypass_actors = [{ actor_id: adminsTeamId, actor_type: 'Team', bypass_mode: 'pull_request' }];
  for (const rule of ruleset.rules) {
    if (rule.type !== 'required_status_checks') continue;
    rule.parameters.required_status_checks = requiredChecks.map((context) => ({
      context,
      integration_id: GITHUB_ACTIONS_INTEGRATION_ID,
    }));
  }
  return ruleset;
}

async function upsertProtectMainRuleset(
  octokit: Octokit,
  owner: string,
  repo: string,
  ruleset: RepositoryRulesetPayload
): Promise<void> {
  const existingRuleset = await findRepositoryRuleset(octokit, owner, repo, ruleset.name);
  const existingRulesetId = existingRuleset?.id;

  await withRetry(
    async () => {
      if (existingRulesetId) {
        await octokit.request('PUT /repos/{owner}/{repo}/rulesets/{ruleset_id}', {
          owner,
          repo,
          ruleset_id: existingRulesetId,
          ...ruleset,
          headers: GITHUB_API_VERSION_HEADER,
        });
        return;
      }

      await octokit.request('POST /repos/{owner}/{repo}/rulesets', {
        owner,
        repo,
        ...ruleset,
        headers: GITHUB_API_VERSION_HEADER,
      });
    },
    {
      shouldRetry: (error) => !isGitHubPermissionOrVisibilityError(error),
    }
  );
}

async function findRepositoryRuleset(
  octokit: Octokit,
  owner: string,
  repo: string,
  rulesetName: string
): Promise<RepositoryRulesetSummary | undefined> {
  const response = await withRetry(
    () =>
      octokit.request('GET /repos/{owner}/{repo}/rulesets', {
        owner,
        repo,
        includes_parents: false,
        targets: 'branch',
        headers: GITHUB_API_VERSION_HEADER,
      }),
    {
      shouldRetry: (error) => !isGitHubPermissionOrVisibilityError(error),
    }
  );
  const rulesets = response.data;
  if (!Array.isArray(rulesets)) return;
  return rulesets.find((ruleset) => ruleset.name === rulesetName && ruleset.source_type === 'Repository');
}
