// GitHub Actions valueless events such as `pull_request:` require YAML null values.
/* eslint-disable unicorn/no-null */

import fs from 'node:fs';
import path from 'node:path';

import * as yaml from '@willbooster/yaml';
import merge from 'deepmerge';

import { logger } from '../logger.js';
import type { PackageConfig } from '../packageConfig.js';
import { runAllWithConcurrencyLimit } from '../utils/concurrencyLimit.js';
import { fsUtil } from '../utils/fsUtil.js';
import { combineMerge } from '../utils/mergeUtil.js';
import { moveToBottom, sortKeys } from '../utils/objectUtil.js';
import { isSkippedReleaseCaller, parseOrgReusableWorkflowCall } from '../utils/orgReusableWorkflowCall.js';
import { repoPublishesPrivatePackages, repoResolvesPrivatePackages } from '../utils/privatePackages.js';
import { dumpYamlOver } from '../utils/yamlUtil.js';
import { hasFnoxSyncFailed, resolveFnoxCiAgeKeySecretName } from './fnoxToml.js';
import { assertPrivateWorkflowRunners, selfHostedRunnerInputSchema } from './workflowRunnerPolicy.js';

interface Workflow {
  name?: string;
  on?: On;
  concurrency?: Concurrency;
  permissions?: Record<string, string>;
  jobs: Record<string, Job>;
}

interface Concurrency {
  group: string;
  'cancel-in-progress': boolean;
  queue?: 'single' | 'max';
}

interface On {
  // GitHub Actions treats `event: null` as a valueless event mapping, e.g.
  // `pull_request:`. `undefined` would omit the event entirely when dumping YAML.
  issues?: Types | null;
  pull_request?: PullRequest | null;
  pull_request_target?: Types | null;
  push?: Push;
  schedule?: Schedule[];
  workflow_dispatch?: null;
}

interface PullRequest {
  'paths-ignore'?: string[];
  types?: string[];
}

interface Push {
  branches: string[];
  paths?: string[];
  'paths-ignore'?: string[];
}

interface Schedule {
  cron: string;
}

interface Types {
  types: string[];
}

interface Job {
  'runs-on'?: string;
  env?: Record<string, string>;
  permissions?: Record<string, string>;
  steps?: Step[];
  uses?: string;
  if?: string;
  secrets?: Record<string, unknown> | 'inherit';
  with?: Record<string, unknown>;
}

interface Step {
  uses?: string;
  with?: Record<string, unknown>;
  run?: string;
}

const workflows = {
  test: {
    name: 'Test',
    on: {
      pull_request: null,
      push: {
        branches: ['main'],
      },
      // Let maintainers re-run the tests by hand.
      workflow_dispatch: null,
    },
    // cf. https://docs.github.com/en/actions/using-jobs/using-concurrency#example-only-cancel-in-progress-jobs-or-runs-for-the-current-workflow
    concurrency: {
      group: '${{ github.workflow }}-${{ github.ref }}',
      'cancel-in-progress': true,
    },
    // None of these may be narrowed just because the reusable test workflow never pushes:
    permissions: {
      // for the test job's skip-duplicate-actions call with cancel_others: true (the reusable
      // test workflow declares no permissions of its own, so its jobs run on this token)
      actions: 'write',
      // for `semantic-release --dry-run`, which does a `git push --dry-run` to verify write
      // access and aborts with EGITNOPERMISSION without it
      contents: 'write',
      // for pkg-preflight PR file listing
      'pull-requests': 'read',
    },
    jobs: {
      test: {
        uses: 'WillBooster/reusable-workflows/.github/workflows/test.yml@main',
      },
    },
  },
  'test-rust': {
    name: 'Test Rust',
    on: {
      pull_request: null,
      push: {
        branches: ['main'],
      },
    },
    concurrency: {
      group: '${{ github.workflow }}-${{ github.ref }}',
      'cancel-in-progress': true,
    },
    jobs: {
      'test-rust': {
        uses: 'WillBooster/reusable-workflows/.github/workflows/test-rust.yml@main',
      },
    },
  },
  release: {
    name: 'Release',
    on: {
      push: {
        branches: [],
      },
    },
    // `queue: max` here too (#974): GitHub's default queue (`single`) cancels an already-PENDING
    // caller run when another one queues — before its job (and the reusable workflow's own
    // job-level `queue: max`) ever starts — silently dropping that release trigger.
    // The caller-level group must NOT reuse the reusable workflow's job-level group name
    // (`release-${{ github.repository }}`): workflow-level and job-level groups share one
    // repository-wide namespace, and identical names deadlock the run ("Canceling since a
    // deadlock for concurrency group ... was detected between 'top level workflow' and '<job>'").
    concurrency: {
      group: '${{ github.workflow }}',
      'cancel-in-progress': false,
      queue: 'max',
    },
    permissions: {
      // https://docs.npmjs.com/trusted-publishers#step-2-configure-your-cicd-workflow
      'id-token': 'write',
      // for semantic-release
      contents: 'write',
    },
    jobs: {
      release: {
        uses: 'WillBooster/reusable-workflows/.github/workflows/release.yml@main',
      },
    },
  },
  'semantic-pr': {
    name: 'Lint PR title',
    // Not `pull_request_target`: GitHub blocks it on public repositories by default.
    on: {
      pull_request: {
        types: ['opened', 'edited', 'synchronize'],
      },
    },
    jobs: {
      'semantic-pr': {
        uses: 'WillBooster/reusable-workflows/.github/workflows/semantic-pr.yml@main',
      },
    },
  },
  // GitHub's dependency graph does not parse bun.lock, so this submits its resolved packages for
  // Dependabot alerts. Alerts follow only default-branch snapshots, and the workflow file itself
  // is a trigger so that merging the generated caller submits the first snapshot.
  'submit-dependencies': {
    name: 'Submit dependencies',
    on: {
      push: {
        branches: ['main'],
        paths: ['bun.lock', '.github/workflows/submit-dependencies.yml'],
      },
      workflow_dispatch: null,
    },
    concurrency: {
      // Per ref, so that a manual run on another branch cannot cancel a default-branch run.
      group: '${{ github.workflow }}-${{ github.ref }}',
      'cancel-in-progress': true,
    },
    jobs: {
      'submit-dependencies': {
        uses: 'WillBooster/reusable-workflows/.github/workflows/submit-dependencies.yml@main',
      },
    },
  },
  sync: {
    name: 'Sync',
    on: {},
    permissions: {
      // for commiting changes
      contents: 'write',
    },
    jobs: {
      sync: { uses: 'WillBooster/reusable-workflows/.github/workflows/sync.yml@main' },
    },
  },
} as const;

type KnownKind = keyof typeof workflows | 'deploy';

export async function generateWorkflows(rootConfig: PackageConfig): Promise<void> {
  // The CLI aborts earlier for such a repository; this guard keeps direct callers from guessing.
  if (!rootConfig.isRepoVisibilityKnown) {
    console.warn('Skipped workflow generation because repository visibility is unknown.');
    return;
  }
  const workflowsPath = path.resolve(rootConfig.dirPath, '.github', 'workflows');
  if (!isReusableWorkflowsRepo(rootConfig.repository) && (await fsUtil.isConfinedWritablePath(workflowsPath))) {
    await assertPrivateWorkflowRunners(rootConfig, workflowsPath);
  }
  return logger.functionIgnoringException('generateWorkflow', async () => {
    if (isReusableWorkflowsRepo(rootConfig.repository)) {
      // Don't touch reusable-workflows repo because it hosts upstream workflow definitions.
      return;
    }

    // With .github or .github/workflows symlinked outside the repository, writeYaml's guards
    // already refuse the writes, but readdir/rm below would still enumerate and DELETE files
    // outside the repository — so require the directory to resolve inside it before any
    // traversal, mkdir, or cleanup.
    if (!(await fsUtil.isConfinedWritablePath(workflowsPath))) {
      console.warn(`Skipped generating workflows because ${workflowsPath} resolves outside the repository.`);
      return;
    }
    await fs.promises.mkdir(workflowsPath, { recursive: true });

    const fileNamesByKind = await collectWorkflowFileNamesByKind(rootConfig, workflowsPath);
    await runAllWithConcurrencyLimit(
      // 実際はKnownKind以外の値も代入されることに注意
      [...fileNamesByKind].map(
        ([kind, fileName]) =>
          () =>
            writeWorkflowYaml(rootConfig, workflowsPath, kind as KnownKind, fileName)
      )
    );
    // The assertion above guarantees that every job of a private repository runs on self-hosted runners.
    if (!rootConfig.isPublicRepo) await disableMiseCacheOnSelfHostedRunners(workflowsPath);
  });
}

/** The cache of mise-action restores and uploads the whole tool directory, which self-hosted runners keep anyway. */
async function disableMiseCacheOnSelfHostedRunners(workflowsPath: string): Promise<void> {
  const entries = await fs.promises.readdir(workflowsPath, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile() || !/\.ya?ml$/u.test(entry.name)) continue;

    const filePath = path.join(workflowsPath, entry.name);
    const workflow = yaml.parse(await fs.promises.readFile(filePath, 'utf8')) as Workflow;
    const miseSteps = Object.values(workflow.jobs)
      .flatMap((job) => job?.steps ?? [])
      .filter((step) => step.uses?.startsWith('jdx/mise-action@') && (step.with?.cache ?? true) === true);
    if (miseSteps.length === 0) continue;

    for (const step of miseSteps) {
      step.with = { ...step.with, cache: "${{ toJSON(runner.environment != 'self-hosted') }}" };
    }
    await writeYaml(workflow, filePath);
  }
}

/** Maps each workflow kind to generate to its file. */
async function collectWorkflowFileNamesByKind(
  rootConfig: PackageConfig,
  workflowsPath: string
): Promise<Map<string, string>> {
  const entries = await fs.promises.readdir(workflowsPath, { withFileTypes: true });
  // wbfy writes .yml workflows, so each kind maps to its .yml file.
  const fileNamesByKind = new Map<string, string>();
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.yml')) continue;
    fileNamesByKind.set(entry.name.slice(0, -'.yml'.length), entry.name);
  }
  // Every application ends with a Bun install, which leaves bun.lock for submit-dependencies.
  const mandatoryKinds = ['test', 'semantic-pr', 'submit-dependencies'];
  if (rootConfig.depending.semanticRelease) {
    mandatoryKinds.push('release');
  }
  if (rootConfig.cargoTomlDirPaths.length > 0) {
    mandatoryKinds.push('test-rust');
  }
  for (const kind of mandatoryKinds) {
    if (!fileNamesByKind.has(kind)) {
      fileNamesByKind.set(kind, `${kind}.yml`);
    }
  }
  if (fileNamesByKind.has('sync')) {
    // The sync workflow's generation owns the force-sync workflow, so processing it as an
    // independent kind would race concurrent writes on the same path.
    fileNamesByKind.delete('sync-force');
  }
  return fileNamesByKind;
}

export function isReusableWorkflowsRepo(repository?: string): boolean {
  // Case-insensitive: GitHub repository names are, and a remote may spell this one any way. Getting it wrong
  // lets wbfy rewrite the repository that hosts the upstream workflow definitions.
  return repository?.toLowerCase().endsWith('/reusable-workflows') ?? false;
}

async function writeWorkflowYaml(
  config: PackageConfig,
  workflowsPath: string,
  kind: KnownKind,
  fileName = `${kind}.yml`
): Promise<void> {
  const filePath = path.join(workflowsPath, fileName);
  const deployProductionFileName = fs.existsSync(path.join(workflowsPath, 'deploy-production.yml'))
    ? 'deploy-production.yml'
    : undefined;

  // A non-generated test-rust.yml in a repo without Rust code merely shares the name; leave it alone.
  if (kind === 'test-rust' && config.cargoTomlDirPaths.length === 0) return;

  const template = structuredClone(kind in workflows ? workflows[kind as keyof typeof workflows] : {}) as Workflow;
  const oldContent = await fsUtil.readFileIfExists(filePath);
  let newSettings =
    oldContent === undefined ? template : mergeExistingWorkflow(config, kind, filePath, template, oldContent);
  if (!newSettings || !('jobs' in newSettings)) return;

  if (kind.startsWith('deploy')) {
    newSettings = {
      ...newSettings,
      // Unlike the release caller, the default queue (`single`) is intentional here: a pending
      // deploy that is cancelled and replaced by a newer one loses nothing — the newer deploy
      // converges the environment to the latest state anyway.
      concurrency: {
        group: '${{ github.workflow }}',
        'cancel-in-progress': false,
      },
    };
    moveToBottom(newSettings, 'jobs');
  }

  if (kind === 'release' && newSettings.jobs.release && deployProductionFileName) {
    newSettings.permissions ??= {};
    newSettings.permissions.actions = 'write';
    newSettings.jobs.release.with ??= {};
    newSettings.jobs.release.with.trigger_deploy_workflow = deployProductionFileName;
  }

  if (!normalizeOrgReusableWorkflowJobs(config, newSettings.jobs, kind)) return;
  addReadOnlyPermissionsToDeployJobs(newSettings);

  if (kind === 'release' && !normalizeReleaseWorkflow(config, newSettings)) {
    await fsUtil.removeConfined(filePath);
    return;
  }
  normalizeTriggers(newSettings, kind, template);
  await writeYaml(newSettings, filePath);

  if (kind === 'sync') {
    await writeSyncForceWorkflow(newSettings, workflowsPath);
  }
}

/** Returns the template merged over the existing workflow, or undefined when the file must stay untouched. */
function mergeExistingWorkflow(
  config: PackageConfig,
  kind: KnownKind,
  filePath: string,
  template: Workflow,
  oldContent: string
): Workflow | undefined {
  let oldSettings: Workflow;
  try {
    oldSettings = yaml.parse(oldContent) as Workflow;
  } catch {
    // An existing workflow wbfy cannot parse must be left untouched: writing the template
    // without merging would silently discard the repository's workflow.
    console.warn(`Skipped generating ${filePath} because the existing content is not parsable as YAML.`);
    return undefined;
  }
  if (typeof oldSettings !== 'object' || oldSettings === null || Array.isArray(oldSettings)) {
    console.warn(`Skipped generating ${filePath} because the existing content is not a workflow.`);
    return undefined;
  }
  const existingJob = oldSettings.jobs?.[kind];
  if (template.jobs?.[kind]?.uses && existingJob && !parseOrgReusableWorkflowCall(existingJob.uses)) {
    return undefined;
  }
  if (kind === 'release' && existingJob && isSkippedReleaseCaller(config.repoAuthor, existingJob.uses)) {
    return undefined;
  }
  return merge.all([template, oldSettings, template], { arrayMerge: combineMerge }) as Workflow;
}

/** Normalizes every job calling an organization reusable workflow and returns whether any exists. */
function normalizeOrgReusableWorkflowJobs(config: PackageConfig, jobs: Workflow['jobs'], kind: KnownKind): boolean {
  let isReusableWorkflow = false;
  for (const job of Object.values(jobs)) {
    // Ignore empty jobs (a bare `jobName:` parses as null), non-reusable workflows, and other
    // organizations' reusable workflows: a same-named `reusable-workflows` repository elsewhere
    // follows a different contract, and normalizing its callers (secret injection/removal,
    // permissions) could break them.
    if (!job || !parseOrgReusableWorkflowCall(job.uses)) continue;

    normalizeJob(config, job, kind);
    isReusableWorkflow = true;
  }
  return isReusableWorkflow;
}

// Deploy callers need no repository writes: the called reusable workflow inherits the caller's
// token permissions, repositories default the token to write, and the reusable deploy workflow
// at main performs no GITHUB_TOKEN writes. The read-only default is injected at the JOB level
// (job permissions do not affect sibling jobs, so inline jobs or pinned callees — whose write
// needs are unaudited — keep theirs), and only when neither the workflow nor the job declares
// its own permissions (OIDC deploys always do, for id-token). run-script callers are excluded
// because arbitrary package scripts may push commits.
function addReadOnlyPermissionsToDeployJobs(settings: Workflow): void {
  if (settings.permissions) return;
  for (const job of Object.values(settings.jobs)) {
    if (!job) continue;
    const call = parseOrgReusableWorkflowCall(job.uses);
    if (!job.permissions && call?.workflowName === 'deploy' && call.ref === 'main') {
      job.permissions = { contents: 'read' };
    }
  }
}

/** Returns false when no trigger remains, in which case the release workflow must be removed. */
function normalizeReleaseWorkflow(config: PackageConfig, settings: Workflow): boolean {
  if (settings.on?.schedule) {
    delete settings.on.push;
  } else if (settings.on?.push && config.release.branches.length > 0) {
    settings.on.push.branches = config.release.branches;
  } else {
    return false;
  }
  settings.on.workflow_dispatch ??= null;
  if (config.isPublicRepo) {
    settings.permissions ??= {};
    settings.permissions['id-token'] = 'write';
  } else {
    delete settings.permissions?.['id-token'];
  }
  return true;
}

function normalizeTriggers(settings: Workflow, kind: KnownKind, template: Workflow): void {
  if (kind === 'semantic-pr' && settings.on) {
    // Other triggers may drive preserved sibling jobs, so only the event is replaced.
    delete settings.on.pull_request_target;
    settings.on.pull_request = template.on?.pull_request;
  }
}

/** Generates the force-sync workflow from the already written sync workflow, consuming `syncSettings`. */
async function writeSyncForceWorkflow(syncSettings: Workflow, workflowsPath: string): Promise<void> {
  if (!syncSettings.jobs.sync?.with) return;

  syncSettings.jobs['sync-force'] = syncSettings.jobs.sync;
  const params = syncSettings.jobs.sync.with.sync_params_without_dest;
  if (typeof params !== 'string') return;

  syncSettings.jobs.sync.with.sync_params_without_dest = `--force ${params}`;
  syncSettings.name = 'Force to Sync';
  syncSettings.on = { workflow_dispatch: null };
  delete syncSettings.jobs.sync;
  await writeYaml(syncSettings, path.join(workflowsPath, 'sync-force.yml'));
}

// The reusable workflows that declare FNOX_AGE_KEY and VERDACCIO_TOKEN under
// on.workflow_call.secrets (see WillBooster/reusable-workflows). Passing either secret to any
// other callee is a GitHub error.
const installCapableReusableWorkflows = new Set(['deploy', 'release', 'run-script', 'test']);
const reusableWorkflowPermissions: Record<string, Record<string, string>> = {
  // skip-duplicate-actions reads workflow runs; cancel_others is false, so read is enough.
  'test-rust': { actions: 'read', contents: 'read' },
  'semantic-pr': { 'pull-requests': 'read' },
  // The dependency submission API requires write access to contents.
  'submit-dependencies': { contents: 'write' },
};

function normalizeJob(config: PackageConfig, job: Job, kind: KnownKind): void {
  // `secrets: inherit` already forwards every caller secret
  // including the ones injected below, so preserve it untouched — property assignments on the
  // string would throw. Caveat: `inherit` forwards secrets under their existing NAMES, so it can
  // never feed PUBLIC_FNOX_AGE_KEY into the callee's declared FNOX_AGE_KEY; a hand-written
  // inherit caller in a PUBLIC fnox repository must be converted to an explicit mapping manually
  // (wbfy never generates the inherit form, and hand-written deviations are fixed in the target
  // repository by policy).
  const secrets = job.secrets === 'inherit' ? undefined : (job.secrets = job.secrets ?? {});

  if (secrets && (kind === 'test' || kind === 'release')) {
    secrets.GH_TOKEN = '${{ secrets.GITHUB_TOKEN }}';
  }

  // fnox.toml carries age-encrypted app secrets; CI decrypts them with the FNOX_AGE_KEY (or, for
  // public repositories, PUBLIC_FNOX_AGE_KEY) organization secret.
  // Key the injection on the *called* reusable workflow, not the caller's filename: callers may have
  // arbitrary names (e.g. scheduled run-script callers), and GitHub rejects passing a secret that the
  // callee does not declare.
  // Only an @main callee is known to follow the current secret contract: a workflow pinned to an
  // older tag or SHA may still declare NPM_TOKEN (and not VERDACCIO_TOKEN), and GitHub rejects a
  // caller whose secrets do not match the selected revision's declarations, so pinned callers keep
  // their secrets untouched.
  const orgWorkflowCall = parseOrgReusableWorkflowCall(job.uses);
  const calledReusableWorkflow = orgWorkflowCall?.ref === 'main' ? orgWorkflowCall.workflowName : undefined;
  if (
    secrets &&
    kind === 'release' &&
    // The secret belongs to the WillBooster organization, whose credentials the other organizations do not share.
    config.repoAuthor === 'WillBooster' &&
    calledReusableWorkflow === 'release' &&
    orgWorkflowCall?.extension === 'yml'
  ) {
    secrets.DISCORD_WEBHOOK_URL ??= '${{ secrets.DISCORD_WEBHOOK_URL_FOR_RELEASE }}';
  }
  const requiredPermissions = calledReusableWorkflow ? reusableWorkflowPermissions[calledReusableWorkflow] : undefined;
  if (requiredPermissions) job.permissions = { ...requiredPermissions };
  // Without this permission, a callee cannot read the files of a private repository, such as its changed workflows.
  if (calledReusableWorkflow === 'semantic-pr' && !config.isPublicRepo) {
    job.permissions = { contents: 'read', ...job.permissions };
  }
  if (secrets) {
    setCalleeSecrets(config, secrets, calledReusableWorkflow);
  }
  // Reconstruct from the parsed call so a differently cased owner (GitHub is case-insensitive
  // there) is also normalized.
  const organization = findReusableWorkflowsOrganization(config);
  if (orgWorkflowCall && organization) {
    job.uses = `${organization}/reusable-workflows/.github/workflows/${orgWorkflowCall.workflowName}.${orgWorkflowCall.extension}@${orgWorkflowCall.ref}`;
  }

  normalizeJobInputs(config, job, kind, orgWorkflowCall?.workflowName);
  if (secrets) {
    // Delete-then-assign moves `secrets` to the end of the job's keys.
    delete job.secrets;
    if (Object.keys(secrets).length > 0) job.secrets = sortKeys(secrets);
  }
}

function normalizeJobInputs(config: PackageConfig, job: Job, kind: KnownKind, workflowName: string | undefined): void {
  job.with ??= {};
  if (kind === 'test-rust') {
    const [rustDirPath] = config.cargoTomlDirPaths;
    if (rustDirPath && rustDirPath !== '.') {
      job.with.working_directory = rustDirPath;
    } else {
      delete job.with.working_directory;
    }
  }

  if (config.doesContainDockerfile && !job.with.ci_label && kind.startsWith('test')) {
    job.with.ci_label = 'large';
  }
  normalizeRunnerInputs(config, job.with, job.uses, workflowName);

  if (Object.keys(job.with).length > 0) {
    sortKeys(job.with);
  } else {
    delete job.with;
  }
}

/** WillBoosterLab calls its own mirror; reviewfixloop, whose repositories are all public, calls WillBooster's directly. */
function findReusableWorkflowsOrganization(config: PackageConfig): string | undefined {
  if (!config.isWillBoosterRepo) return undefined;
  return config.repoAuthor === 'WillBoosterLab' ? 'WillBoosterLab' : 'WillBooster';
}

function setCalleeSecrets(
  config: PackageConfig,
  secrets: Record<string, unknown>,
  calledReusableWorkflow: string | undefined
): void {
  if (calledReusableWorkflow === 'test') {
    // The callee's "Test deploy script" step runs `wb deploy --dry-run`, which plans the Railway IaC.
    if (fs.existsSync(path.resolve(config.dirPath, '.railway', 'railway.ts'))) {
      secrets.RAILWAY_API_TOKEN = '${{ secrets.RAILWAY_API_TOKEN }}';
    } else {
      delete secrets.RAILWAY_API_TOKEN;
    }
  }
  if (!calledReusableWorkflow || !installCapableReusableWorkflows.has(calledReusableWorkflow)) return;

  // The callee routes public (default-registry) installs through the Takumi Guard
  // malicious-package-blocking proxy when this token resolves; an unset organization secret
  // expands to '' and the callee treats that as "feature off", so passing it is always safe.
  secrets.TAKUMI_GUARD_TOKEN = '${{ secrets.TAKUMI_GUARD_TOKEN }}';
  // The callee generates the workspace .npmrc for @willbooster-private/* from VERDACCIO_TOKEN
  // before installing dependencies. Only repositories that actually resolve private packages
  // (or publish to Verdaccio) get the pass-through: everywhere else the credential would flow
  // into CI runs that never use it, so the line is removed instead. The GitHub secret itself is
  // always registered manually and stays registered either way.
  if (repoResolvesPrivatePackages(config)) {
    secrets.VERDACCIO_TOKEN = '${{ secrets.VERDACCIO_TOKEN }}';
  } else {
    delete secrets.VERDACCIO_TOKEN;
  }
  // VERDACCIO_TOKEN is read-only; only release.yml publishes, so only its callers in publishing
  // repositories receive the publish-capable token.
  if (calledReusableWorkflow === 'release' && repoPublishesPrivatePackages(config)) {
    secrets.VERDACCIO_PUBLISH_TOKEN = '${{ secrets.VERDACCIO_PUBLISH_TOKEN }}';
  } else {
    delete secrets.VERDACCIO_PUBLISH_TOKEN;
  }
  if (fs.existsSync(path.resolve(config.dirPath, 'fnox.toml'))) {
    // Public repositories commit world-readable ciphertexts, so they decrypt with a dedicated
    // CI identity (the PUBLIC_FNOX_AGE_KEY organization secret) instead of the org-internal
    // one; the callee still receives it under its declared FNOX_AGE_KEY name. When no CI
    // identity resolves (see fnoxAgeKeyMapping), leave any existing mapping untouched and add
    // none: creating or rewriting one on incomplete information would map a possibly-public
    // repository to the wrong identity, and a fnox recipient sync failure does not stop this
    // generator from writing files — the failed run's rerun fills the mapping in.
    const mapping = fnoxAgeKeyMapping(config);
    if (mapping) {
      secrets.FNOX_AGE_KEY = mapping;
    }
  }
}

function normalizeRunnerInputs(
  config: PackageConfig,
  inputs: Record<string, unknown>,
  uses: string | undefined,
  calleeName: string | undefined
): void {
  if (!config.isRepoVisibilityKnown) return;
  const acceptsRunnerInput = ['test', 'test-rust', 'deploy', 'release', 'run-script'].includes(calleeName ?? '');
  if (config.isPublicRepo && acceptsRunnerInput) {
    inputs.github_hosted_runner = true;
  } else {
    delete inputs.github_hosted_runner;
  }
  if (config.isPublicRepo || inputs.runs_on === undefined) return;
  const labels = selfHostedRunnerInputSchema.safeParse(inputs.runs_on);
  if (labels.success) {
    inputs.runs_on = JSON.stringify(labels.data);
  } else {
    console.warn(`Removed runs_on from ${uses}: private repositories require a self-hosted label array.`);
    delete inputs.runs_on;
  }
}

/**
 * The secret expression the caller maps into the callee's declared FNOX_AGE_KEY, or undefined
 * when the repository state does not identify a usable CI identity — an unknown visibility, a
 * repository no CI scope covers (deriving from the same principal roster as the recipient sync
 * keeps the two from ever disagreeing), or a failed fnox recipient sync, whose ciphertexts may
 * still target the previous identity. The caller must then preserve any existing mapping.
 */
function fnoxAgeKeyMapping(config: PackageConfig): string | undefined {
  if (!config.isRepoVisibilityKnown || hasFnoxSyncFailed()) return undefined;
  const secretName = resolveFnoxCiAgeKeySecretName(config);
  return secretName && `\${{ secrets.${secretName} }}`;
}

async function writeYaml(newSettings: Workflow, filePath: string): Promise<void> {
  // A permissions object emptied by the per-kind deletions (e.g. an existing test-rust caller
  // whose only entry was `actions`) must be dropped entirely: `permissions: {}` strips EVERY
  // token permission from the workflow, unlike the absent key which keeps the defaults.
  if (newSettings.permissions && Object.keys(newSettings.permissions).length === 0) {
    delete newSettings.permissions;
  }
  await fsUtil.writeFileConfined(filePath, dumpYamlOver(await fsUtil.readFileIfExists(filePath), newSettings));
}
