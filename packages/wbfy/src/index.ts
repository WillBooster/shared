import fs from 'node:fs';
import path from 'node:path';

import { defineCommand, runCli, UsageError } from '@willbooster/args';
import { normalizeBunLockfile } from '@willbooster/shared-lib-node/src';
import { ignoreError, ignoreErrorAsync } from '@willbooster/shared-lib/src';
import { lt } from 'semver';

import { updateApprovedCargoCrate } from './commands/updateApprovedCargoCrate.js';
import { updateReleaseAgeExcludes } from './commands/updateReleaseAgeExcludes.js';
import { fixChakraToaster } from './fixers/chakraToaster.js';
import { fixNextConfigJson } from './fixers/nextConfig.js';
import { fixPlaywrightConfig } from './fixers/playwrightConfig.js';
import { fixTypos } from './fixers/typos.js';
import { fixViteConfig } from './fixers/viteConfig.js';
import {
  AGENTS_MD_MAX_BYTES,
  checkAgentsMdSize,
  generateAgentInstructions,
  isAgentsMdCurrent,
  readAgentsMdBytes,
} from './generators/agents.js';
import {
  generateBunfigToml,
  hasCurrentBunReleaseAgeExcludes,
  readBunGlobalStore,
  resolveBunGlobalStore,
  updateBunReleaseAgeExcludes,
} from './generators/bunfig.js';
import { generateCargoConfigToml } from './generators/cargoConfigToml.js';
import { generateClaudeProjectSettings } from './generators/claudeProjectSettings.js';
import { generateDockerignore } from './generators/dockerignore.js';
import { generateEditorconfig } from './generators/editorconfig.js';
import { generateFnoxToml } from './generators/fnoxToml.js';
import { generateGeminiConfig } from './generators/geminiConfig.js';
import { generateGitattributes, renormalizeTrackedTextFiles } from './generators/gitattributes.js';
import { generateGitignore } from './generators/gitignore.js';
import { ensureGlobalReleaseAgeGates } from './generators/globalReleaseAgeGate.js';
import { generateIdeaSettings } from './generators/idea.js';
import { generateLefthook } from './generators/lefthook.js';
import { generateMiseToml, minimumBunVersion } from './generators/miseToml.js';
import { generateRepositoryNpmrc } from './generators/npmrc.js';
import { removeOxfmtConfig } from './generators/oxfmtConfig.js';
import { generateOxlintConfig } from './generators/oxlintConfig.js';
import { generatePackageJson, getWorkspacePackageDirs } from './generators/packageJson.js';
import { generatePrettierignore } from './generators/prettierignore.js';
import { generatePyprojectToml } from './generators/pyprojectToml.js';
import { generatePyrightConfigJson } from './generators/pyrightConfig.js';
import { fixRailwayignore } from './generators/railwayignore.js';
import { generateReadme, markWbfyBadgeIncomplete, readAppliedWbfyVersionLabel } from './generators/readme.js';
import { generateReleaserc } from './generators/releaserc.js';
import { generateRenovateJsonc } from './generators/renovateJsonc.js';
import { generateReviewFixLoopConfig } from './generators/reviewFixLoopConfig.js';
import { activateRustToolchain, generateRustToolchain } from './generators/rustToolchain.js';
import { generateSelfContainedWorkflows } from './generators/selfContainedWorkflow.js';
import { generateTsconfig } from './generators/tsconfig.js';
import { generateUserAgentConfigs } from './generators/userAgentConfigs.js';
import { generateVscodeSettings } from './generators/vscodeSettings.js';
import { ensureWbEnvDefinitions } from './generators/wbEnv.js';
import { generateWorkflows, isReusableWorkflowsRepo } from './generators/workflow.js';
import { setupLabels } from './github/label.js';
import { setupRepositoryRulesets } from './github/ruleset.js';
import { setupGitHubSettings } from './github/settings.js';
import { generateGitHubTemplates } from './github/template.js';
import { logger } from './logger.js';
import { options } from './options.js';
import type { PackageConfig } from './packageConfig.js';
import {
  findUnconvertedWorkerDirPaths,
  getGenCodeScriptError,
  getPackageConfig,
  readWbfyConfig,
} from './packageConfig.js';
import { readProjectDirection } from './projectDirection.js';
import { assertSafeDependencySources } from './utils/dependencySourcePolicy.js';
import { fsUtil } from './utils/fsUtil.js';
import { hasGitHubToken } from './utils/githubUtil.js';
import { doesContainJava, doesContainJsOrTs, usesNextConfig } from './utils/packageCapabilities.js';
import { spawnAndReturnStatus, spawnAndReturnStdout } from './utils/spawnUtil.js';
import { disposeTypeScriptApi } from './utils/typescriptApi.js';
import { getWbfyVersion, getWbfyVersionLabel } from './utils/version.js';
import { getWorkspaceSubDirPaths } from './utils/workspaceUtil.js';

// wbfy may process several repositories in one run, and each must start from the caller's PATH.
const callerPath = process.env.PATH ?? '';
const callerRustEnvironment = Object.fromEntries(
  ['RUSTUP_TOOLCHAIN', 'RUSTUP_HOME', 'CARGO_HOME'].map((key) => [key, process.env[key]])
);

const rootOnlyHiddenOptions = {
  force: { type: 'boolean', alias: 'f', hidden: true },
  skipDeps: { type: 'boolean', alias: 'd', hidden: true },
} as const;

/**
 * Applies only the global release-age gate, without touching any repository. The names of the subcommands are spelled
 * out in full rather than shortened (e.g. `gate`) because the first word can also be a project path: a short name would
 * swallow a directory that happens to share it.
 */
const applyReleaseAgeGateCommand = defineCommand({
  name: 'apply-release-age-gate',
  description:
    "Apply only the organization's minimum-release-age policy to this machine's global package-manager configs",
  options: rootOnlyHiddenOptions,
  // Deliberately without the Bun check in willboosterifyPaths(): the gate must be appliable on a
  // machine whose Bun is outdated, which is exactly a machine that still needs gating.
  run: async () => {
    if (!(await ensureGlobalReleaseAgeGates())) process.exitCode = 1;
  },
});

const generateUserAgentConfigsCommand = defineCommand({
  name: 'generate-user-agent-configs',
  description:
    "Overwrite this user's agent instruction files and status line scripts, merge settings, and update ~/.zshenv",
  epilogue:
    "Overwrites ~/.codex/AGENTS.md, ~/.claude/CLAUDE.md, ~/.gemini/GEMINI.md, and status line scripts with the organization's fixed content, merges the organization's settings into ~/.codex/config.toml (or $CODEX_HOME/config.toml when set), ~/.claude/settings.json, ~/.gemini/antigravity-cli/settings.json, ~/.gemini/config/skills.json, and ~/.gemini/settings.json, and appends a line to ~/.zshenv that makes non-interactive zsh pass unmatched globs through.",
  options: rootOnlyHiddenOptions,
  run: async () => {
    if (!(await generateUserAgentConfigs())) process.exitCode = 1;
  },
});

const cargoUpdateCommand = defineCommand({
  name: 'cargo-update-approved',
  description: 'Update an approved crates.io dependency to an exact version before the minimum publish age',
  options: rootOnlyHiddenOptions,
  positionals: {
    crate: { type: 'string', required: true, description: 'Approved crates.io crate name' },
    release: {
      type: 'string',
      required: true,
      description: 'Exact version to lock. Set the dependency to "=<release>" in Cargo.toml first.',
    },
  },
  run: ({ crate, release }) => updateApprovedCargoCrate(crate, release),
});

const updateReleaseAgeExcludesCommand = defineCommand({
  name: 'update-release-age-excludes',
  description: "Refresh only the release-age excludes in the current repository's bunfig.toml",
  epilogue:
    'Leaves other bunfig.toml settings unchanged; adds the given packages that are in-house and prints the classification as JSON.',
  options: rootOnlyHiddenOptions,
  positionals: {
    packages: {
      type: 'string',
      variadic: true,
      description: 'npm package names that the release-age gate blocks',
    },
  },
  run: ({ packages }) => updateReleaseAgeExcludes(process.cwd(), packages),
});

const wbfyCommand = defineCommand({
  name: 'wbfy',
  description: 'Make a given project follow the WillBooster standard',
  version: getWbfyVersion(),
  detachedBooleans: true,
  options: {
    force: {
      description:
        'Apply wbfy even when the repository already records this wbfy version (root command only; rejected by subcommands)',
      type: 'boolean',
      default: false,
      alias: 'f',
    },
    skipDeps: {
      description:
        'Skip adding managed dependencies and the linker probe (the final `bun install` refreshing the lockfile still runs; root command only, rejected by subcommands)',
      type: 'boolean',
      default: false,
      alias: 'd',
    },
    verbose: {
      description: 'Whether or not to enable verbose mode',
      type: 'boolean',
      default: false,
      alias: 'v',
    },
  },
  positionals: {
    paths: { type: 'string', variadic: true, default: ['.'], description: 'project paths to be wbfied' },
  },
  commands: [
    applyReleaseAgeGateCommand,
    generateUserAgentConfigsCommand,
    cargoUpdateCommand,
    updateReleaseAgeExcludesCommand,
  ],
  before({ verbose, force, skipDeps }, { path }) {
    if (path.length > 0 && (force !== undefined || skipDeps !== undefined)) {
      throw new UsageError('Options --force and --skip-deps are not supported by subcommands.');
    }
    options.isVerbose = verbose;
  },
  async run({ paths, skipDeps, force }) {
    try {
      if (await willboosterifyPaths(paths, skipDeps, force)) process.exitCode = 1;
    } finally {
      // The TypeScript compiler server spawned for AST parsing keeps an open IPC
      // channel that would otherwise prevent the Node.js process from exiting.
      await disposeTypeScriptApi();
    }
  },
});

async function willboosterifyPaths(paths: string[], skipDeps: boolean, force: boolean): Promise<boolean> {
  // Before anything else — even the Bun check below: the developer machine's global
  // package-manager configs must receive the org's minimum-release-age policy on EVERY run,
  // because they are what guards brand-new local projects that have no wbfy-generated repository
  // config yet, and that protection must work before the supported-version check.
  await ensureGlobalReleaseAgeGates();

  const bunVersion = process.versions.bun;
  if (bunVersion && lt(bunVersion, minimumBunVersion)) {
    console.error(`wbfy requires Bun >= ${minimumBunVersion} (found ${bunVersion}). Upgrade Bun and re-run.`);
    return true;
  }

  // A `-dirty-local` label identifies an edited checkout, whose next build produces different files
  // under the same label, so such a run is never treated as already applied.
  const versionLabel = await getWbfyVersionLabel();
  const skippableVersionLabel =
    !force && versionLabel && !versionLabel.endsWith('-dirty-local') ? versionLabel : undefined;

  let hasInvalidPackageConfig = false;
  for (const inputDirPath of paths) {
    // Normalize once at the CLI boundary. Generators use dirPath for cwd and basename decisions;
    // leaving the supported default `.` unresolved would generate an invalid package name of `.`.
    const rootDirPath = path.resolve(inputDirPath);
    // Confine every generated file to this repository (see fsUtil.generateFile). Set BEFORE any
    // fixer writes, and reset on every iteration so a multi-path run never keeps the previous root.
    fsUtil.setRootDirPath(fs.existsSync(rootDirPath) ? rootDirPath : undefined);

    resetCallerToolEnvironment();
    if (!(await willboosterifyRepository(rootDirPath, skipDeps, skippableVersionLabel))) {
      hasInvalidPackageConfig = true;
    }
  }
  return hasInvalidPackageConfig;
}

function resetCallerToolEnvironment(): void {
  process.env.PATH = callerPath;
  for (const [key, value] of Object.entries(callerRustEnvironment)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

/** Returns whether the repository was processed without an error. */
// code-gauge-allow functionNcss -- Generator ordering is the point of this function; splitting it would hide that order.
async function willboosterifyRepository(
  rootDirPath: string,
  skipDeps: boolean,
  skippableVersionLabel: string | undefined
): Promise<boolean> {
  logger.failedSteps.clear();
  const subDirPaths = await listSubPackageDirPaths(rootDirPath);
  const preflightError =
    (await findUnwritableManagedFileError(rootDirPath, subDirPaths)) ??
    findInvalidPackageJsonError(rootDirPath, subDirPaths) ??
    findInvalidWbfyConfigError(rootDirPath) ??
    (await findInvalidProjectDirectionError(rootDirPath));
  if (preflightError) {
    console.error(preflightError);
    return false;
  }
  const packageConfigs = await loadPackageConfigs(rootDirPath, subDirPaths);
  if (!packageConfigs) return false;
  const { rootConfig, allPackageConfigs } = packageConfigs;
  const visibilityError = findUnknownVisibilityError(rootConfig);
  if (visibilityError) {
    console.error(visibilityError);
    return false;
  }
  if (await canSkipRepository(rootConfig, allPackageConfigs, skippableVersionLabel)) {
    console.info(`Skip ${rootDirPath}: wbfy ${skippableVersionLabel} is already applied. Pass --force to re-apply.`);
    return true;
  }
  // Before the first write, so that a failed or killed run is not skipped as already applied.
  await markWbfyBadgeIncomplete(rootDirPath);
  const unconvertedWorkerError = findUnconvertedWorkerError(rootConfig, allPackageConfigs);
  if (unconvertedWorkerError) {
    await allowCfToolchainInstallation(rootConfig);
    console.error(unconvertedWorkerError);
    return false;
  }
  const cloudflareEnvError = await findTrackedCloudflareEnvError(rootConfig, allPackageConfigs);
  if (cloudflareEnvError) {
    console.error(cloudflareEnvError);
    return false;
  }
  warnIfGitHubTokenIsMissing(rootConfig);
  const fixTyposPromise = fixTypos(rootConfig);

  await generateRepositoryNpmrc(allPackageConfigs);
  await generatePyprojectToml(rootConfig);

  if (options.isVerbose) {
    for (const config of allPackageConfigs) {
      console.info(config);
    }
  }
  assertSafeDependencySources(allPackageConfigs);
  // Managed repositories use Bun with mise (and optionally fnox).
  const previousBunGlobalStore = readBunGlobalStore(rootDirPath);
  // Root-level install layout must cover workspace apps too: Next.js commonly lives under
  // packages/* or apps/* while bunfig.toml exists only at the repository root.
  const useGlobalStore = resolveBunGlobalStore(allPackageConfigs, previousBunGlobalStore, skipDeps);
  await generateBunfigToml(rootConfig, useGlobalStore, allPackageConfigs);
  const isMiseTomlUpToDate = await generateMiseToml(rootConfig);
  if (!isMiseTomlUpToDate) {
    // Going on would raise wb, which can need a newer Bun than the image that could not follow.
    console.error(
      `Stopped before changing the dependencies of ${rootDirPath}: resolve the generateMiseToml error above and re-run.`
    );
  }
  if (!isMiseTomlUpToDate || !(await setUpMiseTools(rootConfig, await generateRustToolchain(rootConfig)))) {
    // Left running, it would write into this repository and report its failure during the next one.
    await fixTyposPromise;
    return false;
  }
  await generateFnoxToml(rootConfig);
  // Run after generateFnoxToml so its transactional recipient sync cannot restore a snapshot
  // over definitions inserted here.
  await ensureWbEnvDefinitions(rootConfig, allPackageConfigs);

  // The layout must be verified installable BEFORE any `bun add` mutates package.json files:
  // per-package installs do not stop the run, so a layout that cannot install would drop every
  // managed dependency update for the rest of the run.
  // A docs-only repository has no manifest to probe on its first run; generatePackageJson below
  // creates it before the authoritative refreshBunLock check.
  // fixTypos must finish here: it rewrites source files that the install's lifecycle scripts may
  // read, and Markdown and YAML files that the generators below rewrite.
  await fixTyposPromise;
  if (
    !skipDeps &&
    rootConfig.doesContainPackageJson &&
    !(await probeIsolatedBunInstall(rootDirPath, rootConfig, previousBunGlobalStore, useGlobalStore))
  ) {
    // refreshBunLock below is the authority on whether the final install failed.
    console.warn(`bun install currently fails in ${rootDirPath} under the isolated linker.`);
  }

  await generateRepositoryLevelFiles(rootConfig, allPackageConfigs);
  await generatePackageLevelFiles(rootConfig, allPackageConfigs, skipDeps);
  // Run after every pooled generator write so normalization cannot overwrite a concurrent
  // update, and before cleanup so formatter metadata caches observe the changed files.
  await renormalizeTrackedTextFiles(rootDirPath);
  const isBunLockUpToDate = await refreshAndNormalizeBunLock(rootDirPath);
  await spawnAndReturnStatus('bun', ['cleanup'], rootDirPath);
  // After cleanup, which formats AGENTS_EXTRA.md, or the next run would find AGENTS.md outdated.
  await generateAgentInstructions(rootConfig, allPackageConfigs);
  const agentsMdFitsLimit = await checkAgentsMdSize(rootConfig);
  return isBunLockUpToDate && agentsMdFitsLimit && (await recordAppliedVersion(rootConfig));
}

async function canSkipRepository(
  root: PackageConfig,
  configs: PackageConfig[],
  version: string | undefined
): Promise<boolean> {
  // Exemptions and agent instructions can change between builds. Refresh external state with --force.
  return Boolean(
    version &&
    (await readAppliedWbfyVersionLabel(root.dirPath)) === version &&
    (await hasCurrentBunReleaseAgeExcludes(root)) &&
    (await readAgentsMdBytes(root.dirPath)) <= AGENTS_MD_MAX_BYTES &&
    (await isAgentsMdCurrent(root, configs))
  );
}

async function recordAppliedVersion(rootConfig: PackageConfig): Promise<boolean> {
  if (logger.failedSteps.size === 0) await generateReadme(rootConfig);
  if (logger.failedSteps.size === 0) return true;
  console.error(
    `wbfy could not finish ${rootConfig.dirPath}, because these steps failed: ${[...logger.failedSteps].join(', ')}. See their errors above and re-run.`
  );
  return false;
}

/**
 * The conversion to cf has to install its toolchain first, which the release-age gate blocks until
 * bunfig.toml carries the shared temporary excludes.
 */
async function allowCfToolchainInstallation(rootConfig: PackageConfig): Promise<void> {
  try {
    await updateBunReleaseAgeExcludes(rootConfig);
  } catch (error) {
    // The conversion guidance the caller prints matters more than this convenience.
    console.error(error);
  }
}

async function setUpMiseTools(config: PackageConfig, rustVersion: string | undefined): Promise<boolean> {
  const rootDirPath = config.dirPath;
  // Mise shims reject untrusted configs; pin edits also invalidate trust in paranoid mode.
  // Install lifecycle scripts, native build backends, and cleanup invoke those shims, so
  // trust the generated config before any of them run.
  if ((await spawnAndReturnStatus('mise', ['trust', path.join(rootDirPath, 'mise.toml')], rootDirPath)) !== 0) {
    return false;
  }
  // Lifecycle scripts also invoke Node through shebangs, so both newly installed pins must
  // precede the caller's PATH before any dependency installation runs.
  const installStatus = await spawnAndReturnStatus('mise', ['install'], rootDirPath);
  if (rustVersion && installStatus !== 0) return false;
  await preferPinnedTools(rootDirPath);
  if (rustVersion && !(await activateRustToolchain(config, rustVersion))) return false;
  const bunVersion = await spawnAndReturnStdout('bun', ['--version'], rootDirPath);
  if (!bunVersion || lt(bunVersion, minimumBunVersion)) {
    console.error(
      `wbfy requires the Bun >= ${minimumBunVersion} pinned in ${rootDirPath}/mise.toml (found ${bunVersion}). Fix mise installation and re-run.`
    );
    return false;
  }
  return true;
}

async function preferPinnedTools(rootDirPath: string): Promise<void> {
  const resolved = await Promise.all(
    ['bun', 'node'].map(async (tool) => ({
      tool,
      toolPath: await spawnAndReturnStdout('mise', ['which', tool], rootDirPath),
    }))
  );
  process.env.PATH = [
    ...resolved.filter(({ toolPath }) => toolPath).map(({ toolPath }) => path.dirname(toolPath)),
    callerPath,
  ].join(path.delimiter);
  for (const { tool, toolPath } of resolved) {
    if (!toolPath) {
      console.warn(
        `mise could not resolve the ${tool} pinned in ${rootDirPath}, so ${tool} commands run with the ${tool} on PATH.`
      );
    }
  }
}

function findUnknownVisibilityError(rootConfig: PackageConfig): string | undefined {
  if (!rootConfig.isWillBoosterRepo || rootConfig.isRepoVisibilityKnown) return;
  // An unknown visibility would rewrite tracked files into their public variants (e.g. English agent
  // instructions and templates) and skip every workflow.
  return `wbfy could not read the visibility of ${rootConfig.repoAuthor}/${rootConfig.repoName}, which decides generated files and workflows. Check the network connection and GitHub's rate limit, that the repository exists under that name, and that GH_TOKEN is set to a GitHub token that can read it, then re-run.`;
}

function warnIfGitHubTokenIsMissing(rootConfig: PackageConfig): void {
  if (!rootConfig.isWillBoosterRepo || !rootConfig.repoAuthor || hasGitHubToken()) return;
  console.warn(
    `No GitHub token for ${rootConfig.repoAuthor}, so repository settings, labels, and (where wbfy manages them) rulesets are skipped. Set GH_TOKEN to a GitHub token with administration permission on the repository and re-run with --force to apply them.`
  );
}

async function listSubPackageDirPaths(rootDirPath: string): Promise<string[]> {
  const packagesDirPath = path.join(rootDirPath, 'packages');
  const dirents = (await ignoreErrorAsync(() => fs.promises.readdir(packagesDirPath, { withFileTypes: true }))) ?? [];
  const packagesSubDirPaths = dirents.filter((d) => d.isDirectory()).map((d) => path.resolve(packagesDirPath, d.name));
  // Also cover workspaces declared outside packages/* (e.g. apps/*): they receive the same
  // managed configs (tsconfig.json, package.json conventions, …) as packages/* children.
  const rootPackageJson =
    ignoreError(
      () =>
        JSON.parse(fs.readFileSync(path.resolve(rootDirPath, 'package.json'), 'utf8')) as PackageConfig['packageJson']
    ) ?? {};
  const workspaceSubDirPaths = getWorkspaceSubDirPaths({
    dirPath: rootDirPath,
    packageJson: rootPackageJson,
    doesContainSubPackageJsons: packagesSubDirPaths.some((subDirPath) =>
      fs.existsSync(path.resolve(subDirPath, 'package.json'))
    ),
  });
  return [...new Set([...packagesSubDirPaths, ...workspaceSubDirPaths])].filter(
    (subDirPath) => subDirPath !== path.resolve(rootDirPath)
  );
}

// Refused writes on core managed files would leave the repository partially updated, so skip
// it BEFORE any mutation when one of them is a symlink or resolves outside the repository.
async function findUnwritableManagedFileError(rootDirPath: string, subDirPaths: string[]): Promise<string | undefined> {
  const managedFilePaths = [
    ...[
      '.gitattributes',
      'AGENTS.md',
      'AGENTS_EXTRA.md',
      'bunfig.toml',
      'lefthook.yml',
      'mise.toml',
      'package.json',
      'README.md',
      'tsconfig.json',
    ].map((name) => path.resolve(rootDirPath, name)),
    ...subDirPaths.flatMap((subDirPath) =>
      ['package.json', 'tsconfig.json'].map((name) => path.resolve(subDirPath, name))
    ),
  ];
  const writableResults = await Promise.all(
    managedFilePaths.map((filePath) => fsUtil.isConfinedWritablePath(filePath))
  );
  return writableResults.includes(false)
    ? `Skip ${rootDirPath}: a managed config file is a symlink or resolves outside the repository.`
    : undefined;
}

function findInvalidPackageJsonError(rootDirPath: string, subDirPaths: string[]): string | undefined {
  const preflightErrors = [rootDirPath, ...subDirPaths].flatMap((dirPath) => {
    const packageJsonPath = path.resolve(dirPath, 'package.json');
    if (!fs.existsSync(packageJsonPath)) return [];
    try {
      const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8')) as PackageConfig['packageJson'];
      const error = getGenCodeScriptError({ packageJson });
      return error ? [`${dirPath}: ${error}`] : [];
    } catch {
      return [`${packageJsonPath} is invalid`];
    }
  });
  return preflightErrors.length > 0 ? `Skip ${rootDirPath}:\n${preflightErrors.join('\n')}` : undefined;
}

function findInvalidWbfyConfigError(rootDirPath: string): string | undefined {
  try {
    readWbfyConfig(rootDirPath);
    return undefined;
  } catch (error) {
    return `Skip ${rootDirPath}:\n${path.resolve(rootDirPath, 'wbfy.json')} is invalid: ${String(error)}`;
  }
}

async function findInvalidProjectDirectionError(rootDirPath: string): Promise<string | undefined> {
  try {
    await readProjectDirection(rootDirPath);
    return undefined;
  } catch (error) {
    return `Skip ${rootDirPath}:\n${String(error)}`;
  }
}

/** Returns undefined, after reporting the reason, when the root or a workspace package.json is invalid. */
async function loadPackageConfigs(
  rootDirPath: string,
  subDirPaths: string[]
): Promise<{ rootConfig: PackageConfig; allPackageConfigs: PackageConfig[] } | undefined> {
  // Let getPackageConfig derive isRoot for the entry path: `wbfy <repo>/packages/<app>` is a
  // supported invocation whose target must keep its child classification, so forcing
  // `isRoot: true` here would apply root-only processing (lefthook install, root tsconfig,
  // AGENTS.md, …) to a subpackage.
  const rootConfig = await getPackageConfig(rootDirPath);
  if (options.isVerbose) {
    console.log('rootConfig:', rootConfig);
  }
  if (!rootConfig) {
    console.error(`there is no valid package.json in ${rootDirPath}`);
    return undefined;
  }
  // Every discovered workspace (including non-packages/* layouts such as apps/*) is a child
  // package; the packages/* heuristic inside getPackageConfig would misclassify apps/* as roots.
  const nullableSubPackageConfigs = await Promise.all(
    subDirPaths.map((subDirPath) => getPackageConfig(subDirPath, { isRoot: false }))
  );
  const invalidSubPackageDirPath = subDirPaths.find(
    (subDirPath, index) => !nullableSubPackageConfigs[index] && fs.existsSync(path.join(subDirPath, 'package.json'))
  );
  if (invalidSubPackageDirPath) {
    console.error(`Skip ${rootDirPath}: ${invalidSubPackageDirPath}/package.json is invalid.`);
    return undefined;
  }
  const subPackageConfigs = nullableSubPackageConfigs.filter((config) => !!config);
  return { rootConfig, allPackageConfigs: [rootConfig, ...subPackageConfigs] };
}

function findUnconvertedWorkerError(rootConfig: PackageConfig, allPackageConfigs: PackageConfig[]): string | undefined {
  const unconvertedDirPaths = findUnconvertedWorkerDirPaths(allPackageConfigs);
  return unconvertedDirPaths.length > 0
    ? `Skip ${rootConfig.dirPath} (besides the wbfy badge, wbfy updates only the release-age excludes in this directory's bunfig.toml for such a repository, so that the cf toolchain can be installed: run it at the repository root, whose bunfig.toml Bun reads; an error above means it could not): convert each Worker below from its wrangler config to cloudflare.config.ts with \`cf migrate\` (and upgrade wb in the same change) before applying wbfy.\n${unconvertedDirPaths.join('\n')}`
    : undefined;
}

async function findTrackedCloudflareEnvError(
  rootConfig: PackageConfig,
  allPackageConfigs: PackageConfig[]
): Promise<string | undefined> {
  // The managed ignore rule is unanchored, so a nested copy (e.g. workers/api/.env.cloudflare) is
  // as much a leak as a root one; the wildcard pathspec covers every depth in one query.
  const trackedCloudflareEnvOutput = allPackageConfigs.some((config) => config.isCloudflare)
    ? await spawnAndReturnStdout(
        'git',
        ['-c', 'core.quotePath=false', 'ls-files', '--', '.env.cloudflare', '*/.env.cloudflare'],
        rootConfig.dirPath
      )
    : '';
  const trackedCloudflareEnvPaths = trackedCloudflareEnvOutput
    .split('\n')
    .filter(Boolean)
    .map((filePath) => path.resolve(rootConfig.dirPath, filePath));
  return trackedCloudflareEnvPaths.length > 0
    ? `SECURITY ERROR: Cloudflare credentials must be untracked. Remove ${trackedCloudflareEnvPaths.join(
        ', '
      )} from Git, purge the token from history, and rotate CLOUDFLARE_API_TOKEN before rerunning wbfy.`
    : undefined;
}

async function generateRepositoryLevelFiles(
  rootConfig: PackageConfig,
  allPackageConfigs: PackageConfig[]
): Promise<void> {
  const shouldRunWorkflows = rootConfig.isWillBoosterRepo && !isReusableWorkflowsRepo(rootConfig.repository);
  // Other owners cannot call the organization's reusable workflows (their secrets and runners
  // do not exist there), so any other GitHub-hosted Node.js repository gets self-contained
  // workflows instead — keyed on repository state, never on the owner's identity.
  // rootConfig.isRoot: a direct workspace-child invocation (`wbfy <repo>/packages/<app>`) keeps
  // isRoot false, and GitHub ignores workflow files nested under a package directory.
  const shouldRunSelfContainedWorkflows =
    !shouldRunWorkflows &&
    !isReusableWorkflowsRepo(rootConfig.repository) &&
    !!rootConfig.repository?.startsWith('github:') &&
    rootConfig.isRoot;
  await Promise.all([
    ...(rootConfig.isRoot && rootConfig.cargoTomlDirPaths.length > 0 ? [generateCargoConfigToml(rootConfig)] : []),
    generateDockerignore(rootConfig),
    generateEditorconfig(rootConfig),
    generateGeminiConfig(rootConfig, allPackageConfigs),
    generateGitattributes(rootConfig),
    generateGitHubTemplates(rootConfig),
    generateIdeaSettings(rootConfig),
    fixRailwayignore(rootConfig),
    generateRenovateJsonc(rootConfig, allPackageConfigs),
    generateReleaserc(rootConfig),
    ...(rootConfig.isWillBoosterRepo && rootConfig.isRoot
      ? [generateClaudeProjectSettings(rootConfig), generateReviewFixLoopConfig(rootConfig)]
      : []),
    ...(shouldRunWorkflows ? [generateWorkflows(rootConfig)] : []),
    ...(shouldRunSelfContainedWorkflows ? [generateSelfContainedWorkflows(rootConfig, allPackageConfigs)] : []),
    setupLabels(rootConfig),
    setupRepositoryRulesets(rootConfig),
    setupGitHubSettings(rootConfig),
    // Git hooks are repository-level state: a direct workspace-child invocation must not write a
    // child lefthook.yml or replace the enclosing repository's hook installation.
    ...(rootConfig.isRoot ? [generateLefthook(rootConfig, allPackageConfigs)] : []),
  ]);
}

type PooledGenerator = () => Promise<void>;

async function generatePackageLevelFiles(
  rootConfig: PackageConfig,
  allPackageConfigs: PackageConfig[],
  skipDeps: boolean
): Promise<void> {
  await Promise.all(allPackageConfigs.map((config) => removeOxfmtConfig(config)));
  // Started only after the loop, so that none of them runs while a generatePackageJson rewrites
  // package.json through `bun add` and `bun fmt`.
  const pooledGenerators: PooledGenerator[] = [];
  for (const config of allPackageConfigs) {
    pooledGenerators.push(...getSourceFixers(config));
    await generateGitignore(config, rootConfig);
    if (!config.isRoot && !config.doesContainPackageJson) {
      continue;
    }
    if (doesContainJava(config)) await generatePrettierignore(config);
    await generatePackageJson(config, rootConfig, skipDeps);
    pooledGenerators.push(...getToolConfigGenerators(config, rootConfig));
  }
  await Promise.all(pooledGenerators.map((generate) => generate()));
}

function getSourceFixers(config: PackageConfig): PooledGenerator[] {
  const fixers: PooledGenerator[] = [];
  if (config.depending.playwrightTest) {
    fixers.push(() => fixPlaywrightConfig(config));
  }
  if (usesNextConfig(config)) {
    fixers.push(() => fixNextConfigJson(config));
  }
  if (config.depending.vinext) {
    fixers.push(() => fixViteConfig(config));
  }
  if (config.depending.chakra) {
    fixers.push(() => fixChakraToaster(config));
  }
  return fixers;
}

function getToolConfigGenerators(config: PackageConfig, rootConfig: PackageConfig): PooledGenerator[] {
  const generators: PooledGenerator[] = [];
  if (config.doesContainVscodeSettingsJson) {
    generators.push(() => generateVscodeSettings(config));
  }
  if (doesContainJsOrTs(config)) {
    generators.push(
      () => generateTsconfig(config),
      () => generateOxlintConfig(config, rootConfig)
    );
  } else if (!config.isRoot && config.doesContainPackageJson && doesContainJsOrTs(rootConfig)) {
    generators.push(() => generateOxlintConfig(config, rootConfig));
  }
  if (config.depending.pyright) {
    generators.push(() => generatePyrightConfigJson(config));
  }
  return generators;
}

/** Returns whether the Bun lockfile was refreshed and normalized without an error. */
async function refreshAndNormalizeBunLock(rootDirPath: string): Promise<boolean> {
  let succeeded = true;
  try {
    await refreshBunLock(rootDirPath);
  } catch (error) {
    // A failed install must fail the CLI: exiting 0 with a stale or missing Bun lockfile would
    // hide a broken managed configuration.
    console.error('Failed to refresh the Bun lockfile:', (error as Error | undefined)?.message ?? error);
    succeeded = false;
  }
  try {
    // Bun writes bun.lock before lifecycle scripts, so a failed install can still leave Guard
    // URLs behind. Normalize both success and failure output without replacing the install error.
    const normalizedLockfilePath = normalizeBunLockfile(rootDirPath);
    if (normalizedLockfilePath) {
      console.info(`Removed Takumi Guard proxy URLs from ${normalizedLockfilePath} to keep it registry-agnostic.`);
    }
  } catch (error) {
    console.error('Failed to normalize the Bun lockfile:', (error as Error | undefined)?.message ?? error);
    succeeded = false;
  }
  return succeeded;
}

/**
 * Probes `bun install` under the isolated linker. An incompatibility must be fixed in the
 * repository or in wbfy's managed lists, never by switching the linker. Returns false when the
 * install fails.
 */
async function probeIsolatedBunInstall(
  rootDirPath: string,
  rootConfig: PackageConfig,
  previousGlobalStore: boolean | undefined,
  useGlobalStore: boolean
): Promise<boolean> {
  // A layout switch must probe from a clean tree because Bun does not remove the previous layout's leftovers.
  if (previousGlobalStore !== useGlobalStore) {
    removeNodeModules(rootDirPath, rootConfig);
  }
  // Retry once so a transient failure (registry hiccup, flaky lifecycle script) does not
  // masquerade as a layout incompatibility.
  if ((await spawnAndReturnStatus('bun', ['install'], rootDirPath, 1)) === 0) return true;

  // Clean up the failed attempt so later installs do not run on a polluted tree.
  removeNodeModules(rootDirPath, rootConfig);
  return false;
}

function removeNodeModules(rootDirPath: string, rootConfig: PackageConfig): void {
  // Cover every declared workspace: leftovers can keep phantom dependencies resolvable.
  const nodeModulesPaths = [
    path.resolve(rootDirPath, 'node_modules'),
    ...[...getWorkspacePackageDirs(rootConfig).values()].map((workspaceDir) =>
      path.resolve(rootDirPath, workspaceDir, 'node_modules')
    ),
  ];
  // Never delete through a workspace symlink that escapes this repository.
  const realRootDirPath = fs.realpathSync(rootDirPath);
  for (const nodeModulesPath of nodeModulesPaths) {
    const realParentDirPath = ignoreError(() => fs.realpathSync(path.dirname(nodeModulesPath)));
    if (
      !realParentDirPath ||
      (realParentDirPath !== realRootDirPath && !realParentDirPath.startsWith(realRootDirPath + path.sep))
    ) {
      continue;
    }
    fs.rmSync(nodeModulesPath, { recursive: true, force: true });
  }
}

async function refreshBunLock(rootDirPath: string): Promise<void> {
  // wbfy should update only the packages it explicitly manages through bun add.
  // Running bun update here refreshes unrelated application dependencies and
  // can change product behavior, so keep the existing lock and reconcile it.
  const status = await spawnAndReturnStatus('bun', ['install'], rootDirPath, 1);
  if (status === 0) return;
  throw new Error(`Failed to refresh Bun lockfile: bun install exited with status ${status}`);
}

await runCli(wbfyCommand);
