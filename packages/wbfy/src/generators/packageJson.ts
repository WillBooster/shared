// code-gauge-allow-file fileNcss -- Splitting package normalization across files would broaden this dependency-removal change.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { getGlobIgnore, globIgnore } from '@willbooster/shared-lib-node/src';
import { escapeRegExp, quoteForShell } from '@willbooster/shared-lib/src';
import merge from 'deepmerge';
import fg from 'fast-glob';
import semver from 'semver';
import type { PackageJson, SetRequired } from 'type-fest';
import * as ast from 'typescript/ast';

import { logger } from '../logger.js';
import { generatesCfWorkerTypes, getGenCodeScriptError, type PackageConfig } from '../packageConfig.js';
import { getBlitzNextMajor } from '../utils/blitzNext.js';
import { runWithConcurrencyLimit } from '../utils/concurrencyLimit.js';
import { fsUtil } from '../utils/fsUtil.js';
import { gitHubUtil } from '../utils/githubUtil.js';
import { classifyScriptSegment, splitScriptSegments } from '../utils/managedScriptSegment.js';
import { combineMerge } from '../utils/mergeUtil.js';
import { doesContainJava, doesContainJsOrTs, usesNextConfig } from '../utils/packageCapabilities.js';
import { spawnAndReturnStatus, spawnAndReturnStdout } from '../utils/spawnUtil.js';
import { getTsconfigBaseDependencies, managedTsconfigBaseDependencies } from '../utils/tsconfigBase.js';
import { parseSourceFile } from '../utils/typescriptApi.js';
import {
  isPublishedWillboosterConfigsPackage,
  resolveWillboosterConfigModule,
} from '../utils/willboosterConfigsUtil.js';
import {
  getDeclaredWorkspacePatterns,
  getWorkspacePackageJsonPaths,
  hasDeclaredPackagesStarPattern,
  hasImplicitWorkspaceBaseline,
} from '../utils/workspaceUtil.js';
import { bunMinimumReleaseAgeExcludes, bunMinimumReleaseAgeSeconds } from './bunfig.js';

const oxlintDeps = ['@willbooster/oxlint-config', 'oxlint', 'oxlint-tsgolint'];
// `bun fmt` replaced these formatters, configured by the bunfig.toml `[fmt]` section.
const bunFmtReplacedDeps = ['@willbooster/oxfmt-config', 'oxfmt', 'sort-package-json'];
const typescriptDependency = 'typescript';
const babelReactCompilerDependency = 'babel-plugin-react-compiler';
const wbDependency = '@willbooster/wb';
const buildTsDependency = 'build-ts';
const npmReleasePluginDependency = '@semantic-release/npm';
const lefthookDependency = 'lefthook';
const managedDependencyNames = new Set([
  wbDependency,
  buildTsDependency,
  lefthookDependency,
  typescriptDependency,
  // Mixed @types/bun versions across a monorepo load two bun-types copies, which
  // breaks global interface merging (e.g. Response/Headers) during type checking.
  '@types/bun',
  ...oxlintDeps,
]);
const latestDependencyVersionCache = new Map<string, Promise<string>>();
const packageAgeGateMs = bunMinimumReleaseAgeSeconds * 1000;
const npmPackageTimesCache = new Map<string, Promise<Record<string, string> | undefined>>();
const dependencySectionKeys = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const;

type WritablePackageJson = SetRequired<
  PackageJson,
  'scripts' | 'dependencies' | 'devDependencies' | 'peerDependencies'
>;

interface DependencyUpdates {
  dependencies: string[];
  devDependencies: string[];
  pythonDevDependencies: string[];
}

export async function generatePackageJson(
  config: PackageConfig,
  rootConfig: PackageConfig,
  skipAddingDeps: boolean
): Promise<void> {
  const blitzNextMajor = getBlitzNextMajor(config);
  const blitzNextVersion = blitzNextMajor === undefined ? undefined : await getLatestNextVersion(blitzNextMajor);
  return logger.functionIgnoringException('generatePackageJson', async () => {
    await core(config, rootConfig, skipAddingDeps, blitzNextVersion);
  });
}

async function core(
  config: PackageConfig,
  rootConfig: PackageConfig,
  skipAddingDeps: boolean,
  blitzNextVersion: string | undefined
): Promise<void> {
  const genCodeScriptError = getGenCodeScriptError(config);
  if (genCodeScriptError) throw new Error(genCodeScriptError);
  const filePath = path.resolve(config.dirPath, 'package.json');
  const jsonObj = await readPackageJson(filePath);
  updateScripts(config, jsonObj);
  await ensureTrustedDependencies(config, jsonObj);
  moveManagedToolDependenciesToDevDependencies(jsonObj);
  pruneCapabilityDependentCompilerDependencies(config, jsonObj);
  removeBunFmtReplacedDependencies(jsonObj);
  const dependencyUpdates = await applyPackageJsonConventions(config, rootConfig, jsonObj);
  await normalizePackageMetadata(config, rootConfig, jsonObj, dependencyUpdates);
  if (blitzNextVersion) {
    jsonObj.dependencies.next = blitzNextVersion;
    delete jsonObj.devDependencies.next;
  }
  // On a first run there is no manifest for `bun add` to update reliably. Write the resolved
  // dependency versions into the new manifest directly; the final repository-wide `bun install`
  // then installs them and remains the authoritative failure check.
  await addDependencyVersionsToPackageJson(
    config,
    rootConfig,
    jsonObj,
    dependencyUpdates,
    skipAddingDeps || !config.doesContainPackageJson
  );
  removeEmptyDependencySections(jsonObj);

  delete jsonObj.packageManager;
  // Yarn reads package.json from disk before deciding whether `yarn add -D`
  // conflicts with an existing regular dependency, so this write must finish
  // before installing the managed dependency updates below. It is written in insertion order and
  // sorted by the `bun fmt` run at the end, so a formatting failure cannot cost those updates.
  // A refused write (e.g. a symlinked package.json) must also abort the dependency installation
  // below: `bun add` follows the symlink and would modify the file outside the repository.
  // fsUtil.generateFile() normalizes the trailing newline.
  if (!(await fsUtil.generateFile(filePath, JSON.stringify(jsonObj, undefined, 2)))) return;

  if (!skipAddingDeps) {
    await installDependencyUpdates(config, rootConfig, jsonObj, dependencyUpdates);
  }
  if (config.isRoot && config.depending.semanticRelease) {
    await replaceNpmReleasePlugin(config, rootConfig, filePath);
  }
  await formatPackageJson(config);
}

async function formatPackageJson(config: PackageConfig): Promise<void> {
  // Without `--no-script`, a `fmt` script would run instead. A manifest that the `[fmt]` ignore
  // patterns exclude stays unformatted, as `wb lint --format` leaves it. `--no-config` matches
  // `wb lint --format`, which formats only by the bunfig.toml `[fmt]` section.
  const args = [
    'fmt',
    '--no-script',
    '--no-config',
    '--no-error-on-unmatched-pattern',
    '--sort-package-json',
    '--',
    'package.json',
  ];
  if ((await spawnAndReturnStatus('bun', args, config.dirPath)) !== 0) {
    throw new Error(`Failed to format ${path.join(config.dirPath, 'package.json')} with \`bun fmt\`.`);
  }
}

async function getLatestNextVersion(major: number): Promise<string> {
  const version = await getLatestAgeGatedVersionBelow('next', `${major + 1}.0.0`);
  assert.ok(version && semver.major(version) === major, `Could not resolve a stable Next.js ${major} release`);
  return version;
}

async function readPackageJson(filePath: string): Promise<WritablePackageJson> {
  let jsonObj: PackageJson = {};
  try {
    const jsonText = await fs.promises.readFile(filePath, 'utf8');
    jsonObj = JSON.parse(jsonText) as PackageJson;
  } catch (error) {
    // Documentation-only repositories have no manifest on their first wbfy run. Starting from an
    // empty object lets the normal generator establish the same managed baseline as every other
    // repository; malformed or unreadable existing manifests must still fail loudly.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  jsonObj.scripts = jsonObj.scripts ?? {};
  jsonObj.dependencies = jsonObj.dependencies ?? {};
  jsonObj.devDependencies = jsonObj.devDependencies ?? {};
  jsonObj.peerDependencies = jsonObj.peerDependencies ?? {};
  return jsonObj as WritablePackageJson;
}

function removeBunFmtReplacedDependencies(jsonObj: WritablePackageJson): void {
  for (const dependency of bunFmtReplacedDeps) {
    // Runtime consumers still need the formatter API; bun fmt replaces only development tooling.
    delete jsonObj.devDependencies[dependency];
  }
}

function pruneCapabilityDependentCompilerDependencies(config: PackageConfig, jsonObj: WritablePackageJson): void {
  delete jsonObj.dependencies['@typescript/native-preview'];
  delete jsonObj.devDependencies['@typescript/native-preview'];
  if (!config.doesContainTypeScript && !config.doesContainTypeScriptInPackages) {
    delete jsonObj.dependencies[typescriptDependency];
    delete jsonObj.devDependencies[typescriptDependency];
  } else if (!needsTypeScriptCompiler(config, jsonObj)) {
    // A `typescript` in `dependencies` is a library imported at runtime (e.g. wbfy's own AST parsing).
    delete jsonObj.devDependencies[typescriptDependency];
  }
  if (config.depending.vinext) {
    delete jsonObj.dependencies[babelReactCompilerDependency];
    delete jsonObj.devDependencies[babelReactCompilerDependency];
  }
}

/**
 * `wb typecheck` runs `bun check`, which bundles its own compiler, so only `next build` and
 * scripts or mise tasks calling `tsc` (e.g. to emit declarations or CommonJS) still need the `typescript` package.
 */
function needsTypeScriptCompiler(config: PackageConfig, jsonObj: WritablePackageJson): boolean {
  return (
    isNextFamily(config) ||
    !!jsonObj.devDependencies.next ||
    // Deliberately loose (paths, quotes, operators): a false match only keeps `typescript`.
    // mise tasks count because generated scripts may bridge to them (`mise run <name>`).
    [...Object.values(jsonObj.scripts), ...Object.values(config.miseTasks)].some(
      (script) => script && /(?<![\w-])tsc(?![\w-])/u.test(script)
    )
  );
}

function isNextFamily(config: PackageConfig): boolean {
  return usesNextConfig(config) || config.depending.vinext;
}

function updateScripts(config: PackageConfig, jsonObj: WritablePackageJson): void {
  jsonObj.scripts = { ...jsonObj.scripts, ...generateScripts(config, jsonObj.scripts) };
  const blitzNextMajor = getBlitzNextMajor(config);
  if (blitzNextMajor !== undefined) selectWebpack(jsonObj.scripts, blitzNextMajor);
}

const nextCommandPattern =
  /^(?:\w+=\S* )*(?:(?:bun )?wb dotenv -- |bunx? (?:--bun |run )?)?(?:\S*\/\.bin\/)?next (?:build|dev)(?= |$)/u;

/** Edits only the commands that are certainly Next.js ones, and asks to check every other text that may start Next.js. */
function selectWebpack(scripts: PackageJson.Scripts, nextMajor: number): void {
  for (const [name, script = ''] of Object.entries(scripts)) {
    const uneditedTexts: string[] = [];
    const segments = splitScriptSegments(script);
    if (segments) {
      const newSegments = segments.map((segment) => {
        const newSegment = selectWebpackInCommand(segment, nextMajor);
        if (newSegment === undefined) uneditedTexts.push(segment);
        return newSegment ?? segment;
      });
      if (newSegments.some((segment, index) => segment !== segments[index])) scripts[name] = newSegments.join(' && ');
    } else {
      uneditedTexts.push(script);
    }
    if (nextMajor >= 16 && uneditedTexts.some((text) => /\bnext\b.*\b(?:build|dev)\b/su.test(text))) {
      console.warn(
        `wbfy could not edit all of the "${name}" script (${JSON.stringify(script)}). If it starts Next.js, check that the command selects webpack (--webpack instead of --turbo, --turbopack or no option), which Blitz needs.`
      );
    }
  }
}

/**
 * Blitz's RPC transform is a webpack loader. Next.js 16 uses Turbopack unless `--webpack` is given, while Next.js 15
 * uses webpack by default and rejects `--webpack` as an unknown option. Both reject a second bundler option.
 * Returns `undefined` for a command that is not certainly a Next.js one.
 */
function selectWebpackInCommand(command: string, nextMajor: number): string | undefined {
  const normalizedCommand = command.replaceAll(/\s+/gu, ' ');
  const nextCommand = nextCommandPattern.exec(normalizedCommand)?.[0];
  if (!nextCommand) return undefined;

  const options = normalizedCommand.slice(nextCommand.length).split(' ').filter(Boolean);
  if (options.includes('--custom-webpack')) return command;
  const removedOptions = nextMajor < 16 ? ['--webpack'] : ['--turbo', '--turbopack', '--webpack'];
  return [
    nextCommand,
    ...(nextMajor < 16 ? [] : ['--webpack']),
    ...options.filter((option) => !removedOptions.includes(option)),
  ].join(' ');
}

/**
 * Keeps the project's own segments in order, replacing the first managed gen-code spelling with
 * `bun wb gen-code` and dropping later duplicates. Appends generation only when the script
 * contained none, so nothing is reordered.
 */
function rebuildPostinstallSegments(segments: string[], scripts: PackageJson.Scripts): string[] {
  const kinds = segments.map((segment) => classifyScriptSegment(segment, scripts, true));
  // A wrapper around a customized gen-code already generates; adding another invocation would run every
  // generator twice.
  let generationPlaced = kinds.includes('genCodeWrapper');
  const result: string[] = [];
  for (const [index, segment] of segments.entries()) {
    const kind = kinds[index];
    if (kind === 'custom' || kind === 'genCodeWrapper') {
      result.push(segment);
    } else if (!generationPlaced) {
      result.push('bun wb gen-code');
      generationPlaced = true;
    }
  }
  if (!generationPlaced) result.push('bun wb gen-code');
  return result;
}

/**
 * Normalizes managed gen-code segments while keeping the first segment's position so a custom
 * step that consumes generated output still runs after it. Returns without changing an
 * unparseable script.
 */
function updatePostinstallScript(scripts: PackageJson.Scripts, managesWorkerTypes: boolean): void {
  // `bun wb gen-code` generates the gitignored Worker types itself, so a package with a
  // code-generation or worker-types pipeline gets one managed generation segment.
  if (scripts['gen-code'] || managesWorkerTypes) {
    // Project-owned steps are never dropped, and their POSITION relative to generation is preserved: a step
    // before it may produce the generators' inputs, while one after it may
    // consume the generated types. So the managed generation replaces the first managed segment in place, and is
    // appended only when the script had none. A wrapper around a customized gen-code already performs the
    // generation plus the project's own steps, so it suppresses the replacement entirely.
    const segments = scripts.postinstall === undefined ? [] : splitScriptSegments(scripts.postinstall);
    const keptSegments = segments && rebuildPostinstallSegments(segments, scripts);
    if (keptSegments) {
      scripts.postinstall = keptSegments.join(' && ');
    }
    // Any other unparseable postinstall is left to a human rather than rewritten from a wrong parse.
  }
}

async function applyPackageJsonConventions(
  config: PackageConfig,
  rootConfig: PackageConfig,
  jsonObj: WritablePackageJson
): Promise<DependencyUpdates> {
  const updates: DependencyUpdates = {
    dependencies: [],
    devDependencies: [],
    pythonDevDependencies: [],
  };
  const { devDependencies } = updates;

  addJavaFormatterDependencies(config, rootConfig, jsonObj, devDependencies);
  if (config.isRoot) {
    applyRootPackageJsonConventions(config, rootConfig, jsonObj, updates);
  }

  // fixers/nextConfig.ts enables the compiler, and Next.js
  // resolves `babel-plugin-react-compiler` at build time when React Compiler is on. Add it here so
  // the managed next.config never breaks `next build` with an unresolved-package error.
  // fixers/viteConfig.ts enables it in vinext instead, whose @vitejs/plugin-react runs `oxc-transform-react`.
  if (config.depending.vinext) {
    devDependencies.push('oxc-transform-react');
  } else if (usesNextConfig(config)) {
    devDependencies.push(babelReactCompilerDependency);
  }

  // `wb verify --full` audits every `*.slidev.md` deck with slidev-check, so the checker has to be
  // installed wherever a deck lives.
  if (config.doesContainSlidevMd) {
    devDependencies.push('slidev-check');
  }

  addManagedToolDependencies(jsonObj, updates);
  if (doesContainJsOrTs(config)) {
    devDependencies.push(...oxlintDeps);
    // The generated *.config.ts files are type-checked by the lint project even in JavaScript-only
    // repositories. React Native relies on @tsconfig/react-native's ambient types instead.
    if (!config.depending.reactNative) {
      devDependencies.push('@types/bun');
    }
  }

  const tsconfigBaseDependencies = doesContainJsOrTs(config) ? getTsconfigBaseDependencies(config) : [];
  await removeUnusedTsconfigBaseDependencies(config, jsonObj, tsconfigBaseDependencies);
  devDependencies.push(...tsconfigBaseDependencies);

  if (config.doesContainTypeScript || config.doesContainTypeScriptInPackages) {
    addTypeScriptDependencies(config, jsonObj, devDependencies);
  }

  if (config.isWillBoosterConfigs) {
    return {
      dependencies: updates.dependencies.filter((dep) => !dep.includes('@willbooster/')),
      devDependencies: devDependencies.filter((dep) => !dep.includes('@willbooster/')),
      pythonDevDependencies: updates.pythonDevDependencies,
    };
  }

  return updates;
}

function addJavaFormatterDependencies(
  config: PackageConfig,
  rootConfig: PackageConfig,
  jsonObj: WritablePackageJson,
  devDependencies: string[]
): void {
  if (!doesContainJava(config)) return;
  if (
    !fs.existsSync(path.join(rootConfig.dirPath, '.prettierrc.json')) &&
    !fs.existsSync(path.join(config.dirPath, '.prettierrc.json'))
  ) {
    // The config repository cannot declare its own config packages without risking release
    // dependency cycles; Bun's formatter must load the local JSON instead of an unresolved package.
    jsonObj.prettier = resolveWillboosterConfigModule(config, '@willbooster/prettier-config', '.prettierrc.json');
    devDependencies.push('prettier-plugin-java', '@willbooster/prettier-config');
  }
  devDependencies.push('prettier');
}

function applyRootPackageJsonConventions(
  config: PackageConfig,
  rootConfig: PackageConfig,
  jsonObj: WritablePackageJson,
  updates: DependencyUpdates
): void {
  // Lefthook generation is best-effort and .lefthook is absent from Docker build contexts, so a
  // missing normalizer is valid. Once present, its failure must abort install rather than leave a
  // Guard-pinned lockfile behind; keep that fail-fast grouping explicit before any workspace build.
  jsonObj.scripts.prepare =
    '(bun lefthook install || true) && (test ! -f .lefthook/normalize-bun-lockfile.sh || bash .lefthook/normalize-bun-lockfile.sh)';
  // When @willbooster/wb is a workspace of this repository, the generated `bun wb …` scripts run
  // its gitignored dist build (bin/index.js imports ../dist/index.js), so a fresh checkout must
  // build it during install; registry installs ship a prebuilt dist and need no extra step.
  const wbWorkspaceDir = getWorkspacePackageDirs(rootConfig).get(wbDependency);
  if (wbWorkspaceDir) {
    // Quoted unless the name carries no shell meaning, so that `$(…)` or a variable a hostile
    // directory name could smuggle into the generated script never reaches the shell unquoted.
    jsonObj.scripts.prepare += ` && bun run --cwd ${quoteForShell(wbWorkspaceDir)} build`;
  }
  updates.devDependencies.push(lefthookDependency);

  if (config.depending.semanticRelease) {
    applySemanticReleaseConventions(config, jsonObj, updates.devDependencies);
  }
  applyPlaywrightConventions(config, jsonObj, updates);
  normalizeWorkspaces(config, jsonObj);
}

function applySemanticReleaseConventions(
  config: PackageConfig,
  jsonObj: WritablePackageJson,
  devDependencies: string[]
): void {
  const scriptInstallsSemanticRelease = doesReleaseScriptInstallSemanticRelease(jsonObj.scripts.release);
  if (scriptInstallsSemanticRelease) delete jsonObj.devDependencies['semantic-release'];
  // Read after generateReleaserc has removed the preset, so a config it could not rewrite keeps the package.
  const releasercPath = path.resolve(config.dirPath, '.releaserc.json');
  if (fs.existsSync(releasercPath) && !/conventionalcommits/i.test(fs.readFileSync(releasercPath, 'utf8'))) {
    delete jsonObj.devDependencies['conventional-changelog-conventionalcommits'];
  }
  // semantic-release 26 resolves plugins from @semantic-release/core's directory and then the
  // project root, so a plugin that only semantic-release itself depends on is not found under
  // Bun's isolated linker or from a bunx/npx cache.
  for (const dependency of [
    ...(scriptInstallsSemanticRelease ? [] : ['semantic-release']),
    // wb replaces the npm plugin.
    ...config.release.plugins.filter(
      (plugin) => isSemanticReleasePluginPackage(plugin) && plugin !== npmReleasePluginDependency
    ),
  ]) {
    if (!jsonObj.devDependencies[dependency] && !jsonObj.dependencies[dependency]) {
      devDependencies.push(dependency);
    }
  }
  jsonObj.version = '0.0.0-semantically-released';
}

/**
 * semantic-release depends on @semantic-release/npm even where nothing is published, and the npm CLI that it depends on
 * bundles a vulnerable tar, which no override of tar reaches. The override replaces the package with the repository's
 * own wb, whose main export is the plugin that .releaserc.json names instead.
 */
async function replaceNpmReleasePlugin(
  config: PackageConfig,
  rootConfig: PackageConfig,
  filePath: string
): Promise<void> {
  // Read again, since `bun add` may have raised wb.
  const jsonObj = await readPackageJson(filePath);
  const wbSpecifier = jsonObj.dependencies[wbDependency] ?? jsonObj.devDependencies[wbDependency];
  const wbVersion =
    semver.valid(wbSpecifier) ?? semver.valid(await getManagedDependencyVersion(config, rootConfig, wbDependency));
  if (!wbVersion) {
    logger.failedSteps.add(`replace ${npmReleasePluginDependency} in ${config.dirPath}`);
    return;
  }
  delete jsonObj.dependencies[npmReleasePluginDependency];
  delete jsonObj.devDependencies[npmReleasePluginDependency];
  jsonObj.overrides = { ...jsonObj.overrides, [npmReleasePluginDependency]: `npm:${wbDependency}@${wbVersion}` };
  removeEmptyDependencySections(jsonObj);
  await fsUtil.generateFile(filePath, JSON.stringify(jsonObj, undefined, 2));
}

function applyPlaywrightConventions(
  config: PackageConfig,
  jsonObj: WritablePackageJson,
  updates: DependencyUpdates
): void {
  if (config.depending.playwrightTest) {
    // Since artillery requires a specific version of @playwright/test
    const hasArtillery = jsonObj.dependencies.artillery || jsonObj.devDependencies.artillery;
    // Since llm-toolbox requires @playwright/test in dependencies
    if (!hasArtillery && !jsonObj.dependencies['@playwright/test']) {
      updates.devDependencies.push('@playwright/test');
    }
  }
  if (config.depending.playwrightRuntime) {
    // Runtime imports need the standalone package after Docker pruning removes devDependencies.
    jsonObj.dependencies.playwright ??=
      jsonObj.devDependencies.playwright ??
      jsonObj.dependencies['@playwright/test'] ??
      jsonObj.devDependencies['@playwright/test'];
    updates.dependencies.push('playwright');
    delete jsonObj.devDependencies.playwright;
  } else if (config.depending.playwrightTest) {
    delete jsonObj.dependencies.playwright;
    delete jsonObj.devDependencies.playwright;
  }
}

function normalizeWorkspaces(config: PackageConfig, jsonObj: WritablePackageJson): void {
  if (config.doesContainSubPackageJsons) {
    // We don't allow non-array workspaces in monorepo. Yarn v1's object form keeps its
    // declared patterns (workspaces.packages); only extras such as nohoist are dropped.
    // Force `packages/*` only when it actually matches a workspace manifest: an apps/*-only
    // monorepo must not get a never-matching pattern appended to its declaration. A
    // baseline-seeding declaration needs no forced pattern at all — the seeded baseline
    // (`*/*` or `**`) already covers packages/*. The forced pattern is PREPENDED: Bun
    // evaluates workspace patterns sequentially, so a positive pattern placed after a user
    // negation would re-include the negated packages. A declaration that already covers
    // packages/* under normalization (e.g. `./packages/*`) is kept verbatim: forcing a textual
    // `packages/*` next to it would persist a duplicate equivalent pattern.
    const forcedPatterns =
      !hasImplicitWorkspaceBaseline(jsonObj.workspaces) &&
      !hasDeclaredPackagesStarPattern(jsonObj.workspaces) &&
      fg.globSync('packages/*/package.json', { cwd: config.dirPath, ignore: ['**/node_modules/**'] }).length > 0
        ? ['packages/*']
        : [];
    jsonObj.workspaces = merge.all([forcedPatterns, getDeclaredWorkspacePatterns(jsonObj.workspaces)], {
      arrayMerge: combineMerge,
    });
    // Both inputs can be empty (e.g. packages/package.json without any packages/*/package.json
    // and no declared workspaces); do not persist a meaningless `workspaces: []`.
    if (Array.isArray(jsonObj.workspaces) && jsonObj.workspaces.length === 0) {
      delete jsonObj.workspaces;
    }
  } else if (Array.isArray(jsonObj.workspaces)) {
    jsonObj.workspaces = jsonObj.workspaces.filter(
      (workspace) =>
        fg.globSync(workspace, {
          dot: true,
          cwd: config.dirPath,
          ignore: globIgnore,
        }).length > 0
    );
    if (jsonObj.workspaces.length === 0) {
      delete jsonObj.workspaces;
    }
  }
}

function addManagedToolDependencies(jsonObj: WritablePackageJson, updates: DependencyUpdates): void {
  if (!isWbPackage(jsonObj)) {
    // A `workspace:` specifier depends on the wb developed in this repository (e.g.
    // WillBooster/shared itself); installing the latest registry release over it would silently
    // replace the local build with a published one, so leave such a declaration untouched.
    const wbSpecifier = jsonObj.dependencies[wbDependency] ?? jsonObj.devDependencies[wbDependency];
    if (!wbSpecifier?.startsWith('workspace:')) {
      const section = shouldKeepWbAsRuntimeDependency(jsonObj) ? updates.dependencies : updates.devDependencies;
      section.push(wbDependency);
    }
  }
  // build-ts owns TypeScript execution and declaration emit. wbfy must always
  // keep existing build-ts users current because older releases can emit .d.ts
  // files at paths that no longer match package exports.
  if (
    jsonObj.dependencies[buildTsDependency] ||
    jsonObj.devDependencies[buildTsDependency] ||
    Object.values(jsonObj.scripts).some((script) => script?.includes(buildTsDependency))
  ) {
    const section = shouldKeepBuildTsAsRuntimeDependency(jsonObj) ? updates.dependencies : updates.devDependencies;
    section.push(buildTsDependency);
  }
}

function addTypeScriptDependencies(
  config: PackageConfig,
  jsonObj: WritablePackageJson,
  devDependencies: string[]
): void {
  if (needsTypeScriptCompiler(config, jsonObj)) {
    devDependencies.push(typescriptDependency);
  }
  if (
    jsonObj.dependencies.jest ||
    jsonObj.devDependencies.jest ||
    jsonObj.dependencies['@jest/globals'] ||
    jsonObj.devDependencies['@jest/globals'] ||
    jsonObj.dependencies['ts-jest'] ||
    jsonObj.devDependencies['ts-jest']
  ) {
    devDependencies.push('@types/jest');
  }
}

function isSemanticReleasePluginPackage(pluginName: string): boolean {
  return /^@semantic-release\/[^/]+$/u.test(pluginName);
}

function doesReleaseScriptInstallSemanticRelease(script: unknown): boolean {
  if (typeof script !== 'string') return false;
  return /\b(?:bunx|npx|pnpm\s+dlx|yarn\s+dlx)\s+semantic-release(?:@\S+)?\b/u.test(script);
}

function moveManagedToolDependenciesToDevDependencies(jsonObj: WritablePackageJson): void {
  for (const [dependency, keepAsRuntime] of [
    [wbDependency, shouldKeepWbAsRuntimeDependency(jsonObj)],
    [buildTsDependency, shouldKeepBuildTsAsRuntimeDependency(jsonObj)],
  ] as const) {
    if (keepAsRuntime) {
      const devVersion = jsonObj.devDependencies[dependency];
      if (!devVersion) continue;
      const runtimeVersion = jsonObj.dependencies[dependency];
      if (!runtimeVersion || isNewerPackageVersion(devVersion, runtimeVersion)) {
        jsonObj.dependencies[dependency] = devVersion;
      }
      delete jsonObj.devDependencies[dependency];
    } else if (jsonObj.dependencies[dependency]) {
      jsonObj.devDependencies[dependency] ??= jsonObj.dependencies[dependency];
      delete jsonObj.dependencies[dependency];
    }
  }
}

function shouldKeepWbAsRuntimeDependency(jsonObj: PackageJson): boolean {
  // A repository whose production image starts without wb lists it only in devDependencies, which keeps the
  // dependency tree of wb out of the image. The scripts alone do not show whether production runs them.
  if (jsonObj.devDependencies?.[wbDependency] && !jsonObj.dependencies?.[wbDependency]) return false;

  // Production images run migrations after devDependencies are pruned, just as package managers
  // run postinstall during production installs, so both entry points must retain the wb binary.
  // Keep the word match conservative: supported custom wrappers can put wb inside shell loops that
  // the command-position parser cannot classify, while a false positive only retains the CLI.
  return [jsonObj.scripts?.postinstall, jsonObj.scripts?.['db-migrate']].some(
    (script) => typeof script === 'string' && /\bwb\b/u.test(script)
  );
}

function shouldKeepBuildTsAsRuntimeDependency(jsonObj: PackageJson): boolean {
  const prisma = jsonObj.prisma as { seed?: unknown } | undefined;
  return doesSeedCommandUseBuildTs(prisma?.seed) || doesSeedCommandUseBuildTs(jsonObj.scripts?.seed);
}

function doesSeedCommandUseBuildTs(seedCommand: unknown): boolean {
  // Production Docker images run seed scripts after devDependencies are pruned,
  // so TypeScript seed runners must remain available at runtime.
  return typeof seedCommand === 'string' && /(?<![\w-])build-ts(?![\w-])/u.test(seedCommand);
}

const dependencyDeclarationSections = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
] as const;

/**
 * Forces store-incompatible packages to stay project-local when the generated bunfig.toml enables
 * Bun's global store: `chakra typegen` (run by `wb gen-code`)
 * writes generated types into the installed @chakra-ui/react package, which would otherwise
 * mutate the machine-wide store shared across repositories, and drizzle-kit requires drizzle-orm
 * without declaring it, which the store realpath places beyond a plain node_modules walk-up.
 * Listing them in `trustedDependencies` makes Bun materialize a per-project copy under
 * `node_modules/.bun/`, whose sibling `node_modules/.bun/node_modules/` links every installed
 * package and therefore resolves the undeclared requires.
 */
async function ensureTrustedDependencies(config: PackageConfig, jsonObj: WritablePackageJson): Promise<void> {
  // Bun consults trustedDependencies in the workspace root's package.json only, so the list is
  // managed there and must cover dependencies declared anywhere in the repository.
  if (!config.isRoot) return;
  const bunJsonObj = jsonObj as WritablePackageJson & { trustedDependencies?: string[] };
  const requiredWbfyPackages = getRequiredTrustedDependencies(await collectDeclaredDependencies(config, jsonObj));

  // wbfy fully owns this field: a package whose lifecycle scripts must run gets added to wbfy
  // itself instead of to individual repositories, so unmanaged entries are always removed —
  // including an explicitly empty deny-all list, whose deletion deliberately restores Bun's
  // default allow-list (the ownership policy chosen in #975).
  const existingTrusted = bunJsonObj.trustedDependencies;
  if (requiredWbfyPackages.length === 0) {
    if (existingTrusted !== undefined) {
      // Deleting the field restores Bun's full default allow-list, so only entries outside that
      // list actually lose their lifecycle scripts.
      await warnAboutRemovedTrustedDependencies(config, existingTrusted, new Set());
      delete bunJsonObj.trustedDependencies;
    }
    return;
  }

  // An explicit trustedDependencies list REPLACES Bun's default allow-list instead of extending
  // it, and Bun prints no warning for the postinstalls it consequently skips (e.g. @railway/cli
  // downloads its binary in postinstall and exits 1 without one). Include the ENTIRE default list:
  // entries for packages that are not installed are inert, and this is the only representation
  // that stays correct for transitive dependencies the final `bun install` resolves after this
  // runs — an intersection with a missing or stale lockfile would silently drop them.
  const defaultTrustedDependencies = await getDefaultTrustedDependencies(config);
  // lefthook is appended explicitly so the default-list lookup failing cannot drop it: it is
  // required in every managed repository.
  const newTrustedPackages = new Set([
    ...requiredWbfyPackages,
    lefthookDependency,
    ...(defaultTrustedDependencies ?? []),
  ]);
  await warnAboutRemovedTrustedDependencies(config, existingTrusted ?? [], newTrustedPackages);
  bunJsonObj.trustedDependencies = [...newTrustedPackages].toSorted();
}

/** Maps every dependency declared in the repository to all of its declared version ranges. */
async function collectDeclaredDependencies(
  config: PackageConfig,
  jsonObj: PackageJson
): Promise<Map<string, string[]>> {
  // Bun installs optional and peer dependencies by default, so all declaration sections count.
  // Every declared range is kept per package: a root declaration must not mask a workspace one
  // (e.g. root @chakra-ui/cli v2 alongside a workspace on v3).
  const declaredDependencies = new Map<string, string[]>();
  addDeclaredDependencies(declaredDependencies, jsonObj);
  for (const packageJsonPath of getWorkspacePackageJsonPaths(config)) {
    try {
      addDeclaredDependencies(
        declaredDependencies,
        JSON.parse(await fs.promises.readFile(path.resolve(config.dirPath, packageJsonPath), 'utf8')) as PackageJson
      );
    } catch {
      // ignore unreadable workspace package.json
    }
  }
  return declaredDependencies;
}

function addDeclaredDependencies(declaredDependencies: Map<string, string[]>, packageJson: PackageJson): void {
  for (const section of dependencyDeclarationSections) {
    for (const [dependencyName, versionRange] of Object.entries(packageJson[section] ?? {})) {
      if (typeof versionRange !== 'string') continue;
      const versionRanges = declaredDependencies.get(dependencyName);
      if (versionRanges) {
        versionRanges.push(versionRange);
      } else {
        declaredDependencies.set(dependencyName, [versionRange]);
      }
    }
  }
}

function getRequiredTrustedDependencies(declaredDependencies: ReadonlyMap<string, string[]>): string[] {
  // Only @chakra-ui/cli v3's `chakra typegen` writes into the installed @chakra-ui/react;
  // v2's `chakra-cli tokens` writes into @chakra-ui/styled-system instead, so trusting
  // @chakra-ui/react there would force a useless project-local copy without fixing gen-code.
  // Mirror wb gen-code's classification: only a range whose leading major parses to 2 selects the
  // v2 command, so digitless specs like `latest` or catalog references count as v3.
  const hasChakraCliV3 = (declaredDependencies.get('@chakra-ui/cli') ?? []).some(
    (versionRange) => /\d+/u.exec(versionRange)?.[0] !== '2'
  );
  return [
    ...(hasChakraCliV3 && declaredDependencies.has('@chakra-ui/react') ? ['@chakra-ui/react'] : []),
    ...(declaredDependencies.has('drizzle-kit') ? ['drizzle-kit'] : []),
    // blitz and @blitzjs/auth require react (and other peers) without declaring them, relying on
    // hoisting, which the global-store layout places beyond their walk-up (observed in
    // WillBooster/survey-system: `next build` page-data collection dies with "Cannot find module
    // 'react'" from @blitzjs/auth). @blitzjs/rpc is NOT listed because it properly declares its
    // react/@tanstack peers, so Bun links them into its store entry. @blitzjs/next is
    // deliberately NOT listed either: trusting it would run its postinstall (`blitz codegen`),
    // which patches the installed next package in place — repositories patch out that postinstall
    // with `bun patch` instead, which also keeps the package project-local.
    ...(declaredDependencies.has('blitz') ? ['blitz'] : []),
    ...(declaredDependencies.has('@blitzjs/auth') ? ['@blitzjs/auth'] : []),
    // Bun does not link @hookform/resolvers' OPTIONAL validator peers (e.g. zod) into its
    // global-store entry even when the project installs them, so its server-side
    // `import 'zod'` fails from the store (observed in WillBooster/survey-system).
    ...(declaredDependencies.has('@hookform/resolvers') ? ['@hookform/resolvers'] : []),
    // @zoom/rtms installs its native rtms.node binding in a lifecycle script. Without explicit
    // trust, Bun skips that script and the package fails as soon as the Zoom bot imports it
    // (observed in WillBooster/smartse-zoom-bot).
    ...(declaredDependencies.has('@zoom/rtms') ? ['@zoom/rtms'] : []),
  ];
}

// The packages wbfy itself may write into trustedDependencies; their removal is managed cleanup,
// never a loss of user policy.
const wbfyManagedTrustedDependencies = new Set([
  '@blitzjs/auth',
  '@chakra-ui/react',
  '@hookform/resolvers',
  '@zoom/rtms',
  'blitz',
  'drizzle-kit',
  lefthookDependency,
]);

async function warnAboutRemovedTrustedDependencies(
  config: PackageConfig,
  existingTrusted: readonly string[],
  keptPackages: ReadonlySet<string>
): Promise<void> {
  // A default-trusted entry never loses anything by removal: while the package is installed the
  // kept list (or, when the field is deleted, Bun's own default list) still trusts it.
  const defaultTrustedDependencies = await getDefaultTrustedDependencies(config);
  const removedPackages = existingTrusted.filter(
    (pkg) => !keptPackages.has(pkg) && !wbfyManagedTrustedDependencies.has(pkg) && !defaultTrustedDependencies?.has(pkg)
  );
  if (removedPackages.length > 0) {
    console.warn(
      `Removing unmanaged trustedDependencies entries: ${removedPackages.join(', ')}. wbfy owns this field; if their lifecycle scripts are required, add the packages to wbfy itself.`
    );
  }
}

let cachedDefaultTrustedDependencies: Set<string> | undefined;

/** Fetches Bun's default trusted-dependency allow-list from the Bun version installing the repository. */
async function getDefaultTrustedDependencies(config: PackageConfig): Promise<Set<string> | undefined> {
  if (!cachedDefaultTrustedDependencies) {
    // Bun colorizes the list markers when FORCE_COLOR is set (e.g. by test runners on CI), so
    // ANSI escape sequences must be stripped before parsing.
    const stdout = await spawnAndReturnStdout('bun', ['pm', 'default-trusted'], config.dirPath);
    // oxlint-disable-next-line no-control-regex -- matching ANSI escape sequences requires the ESC control character
    const plainStdout = stdout.replaceAll(/\u001B\[[0-9;]*m/gu, '');
    const parsedDependencies = new Set(
      [...plainStdout.matchAll(/^\s*-\s+(\S+)$/gmu)].map((match) => match[1] as string)
    );
    if (parsedDependencies.size === 0) {
      // Do not cache the failure: a target-local problem (e.g. an unreadable package.json) must
      // not deny the default list to every later target of a multi-path run.
      console.warn('Failed to read the default allow-list via `bun pm default-trusted`.');
      return undefined;
    }
    cachedDefaultTrustedDependencies = parsedDependencies;
  }
  return cachedDefaultTrustedDependencies;
}

async function normalizePackageMetadata(
  config: PackageConfig,
  rootConfig: PackageConfig,
  jsonObj: WritablePackageJson,
  dependencyUpdates: DependencyUpdates
): Promise<void> {
  if (!jsonObj.name) {
    jsonObj.name = path.basename(config.dirPath);
  }

  // Explicit root publishing intent takes precedence over wbfy's private monorepo-root default.
  if (config.doesContainSubPackageJsons && (config.release.npmPublishesRoot || jsonObj.publishConfig)) {
    delete jsonObj.private;
  } else if (config.doesContainSubPackageJsons && !config.release.npm && !jsonObj.publishConfig) {
    jsonObj.private = true;
  }
  if (!jsonObj.license) {
    jsonObj.license = 'UNLICENSED';
  }
  if (!jsonObj.private && jsonObj.license !== 'UNLICENSED' && rootConfig.isPublicRepo) {
    jsonObj.publishConfig ??= {};
    jsonObj.publishConfig.access ??= 'public';
    // Without an explicit registry, npm resolves the publish target from the workspace .npmrc,
    // whose default registry on CI may be the Takumi Guard install proxy — which rejects
    // `npm publish` with 405 (shared#1072). `??=` keeps a deliberately different registry.
    jsonObj.publishConfig.registry ??= 'https://registry.npmjs.org/';
  }
  if (config.isWillBoosterRepo) {
    jsonObj.author = 'WillBooster Inc.';
  }
  await normalizePublishedConfigPackageMetadata(config, jsonObj);
  if (!config.isRoot && jsonObj.private && !jsonObj.main) {
    // Make VSCode possible to refactor code across subpackages.
    jsonObj.main = './src';
  }

  if (!config.doesContainSubPackageJsons) {
    if (config.doesContainPubspecYaml) {
      applyFlutterScripts(config, jsonObj.scripts);
    }
    await applyPythonScripts(config, jsonObj.scripts, dependencyUpdates);
  }

  if (config.repository || jsonObj.repository) {
    jsonObj.repository = formatRepositoryForPackageJson(config.repository ?? jsonObj.repository, jsonObj.repository);
  }

  if (shouldGenerateWbGenCodeScript(config)) {
    normalizeGenCodeScript(jsonObj.scripts);
  }
  updatePostinstallScript(jsonObj.scripts, generatesCfWorkerTypes(config));
}

function applyFlutterScripts(config: PackageConfig, scripts: PackageJson.Scripts): void {
  scripts.lint = 'flutter analyze';
  scripts['lint-fix'] = 'bun run lint';
  const dirs = ['lib', 'test', 'test_driver'].filter((dir) => fs.existsSync(path.resolve(config.dirPath, dir)));
  if (dirs.length > 0) {
    scripts['format-code'] = `dart format $(find ${dirs.join(
      ' '
    )} -name generated -prune -o -name '*.freezed.dart' -prune -o -name '*.g.dart' -prune -o -name '*.dart' -print)`;
    scripts.format = appendFormatCodeCommand(scripts.format);
  }
}

async function applyPythonScripts(
  config: PackageConfig,
  scripts: PackageJson.Scripts,
  dependencyUpdates: DependencyUpdates
): Promise<void> {
  const pythonPackageManager = getPythonPackageManager(config);
  if (!pythonPackageManager) return;

  const scriptRunner = 'bun run';
  scripts['common/ci-setup'] = `${scriptRunner} setup-${pythonPackageManager}`;
  delete scripts[`setup-${pythonPackageManager === 'poetry' ? 'uv' : 'poetry'}`];
  scripts[`setup-${pythonPackageManager}`] = getPythonSetupCommand(pythonPackageManager);
  const pythonFiles = await fg.glob('**/*.py', {
    cwd: config.dirPath,
    dot: true,
    ignore: await getGlobIgnore(config.dirPath),
  });
  const dirNameSet = new Set<string>();
  for (const pythonFile of pythonFiles) {
    const [first, second] = pythonFile.split('/');
    if (first && second) {
      dirNameSet.add(first);
    }
  }
  if (dirNameSet.size === 0) return;

  const dirNamesStr = [...dirNameSet].join(' ');
  const pythonRunner = `${pythonPackageManager} run`;
  scripts['format-code'] =
    `${pythonRunner} isort --profile black ${dirNamesStr} && ${pythonRunner} black ${dirNamesStr}`;
  if (scripts.lint) {
    scripts.lint = `${pythonRunner} flake8 ${dirNamesStr} && ${scripts.lint}`;
  } else {
    scripts.lint = `${pythonRunner} flake8 ${dirNamesStr}`;
    scripts['lint-fix'] = `${scriptRunner} lint`;
  }
  scripts.format = appendFormatCodeCommand(scripts.format);
  dependencyUpdates.pythonDevDependencies.push('black', 'isort', 'flake8');
}

function normalizeGenCodeScript(scripts: PackageJson.Scripts): void {
  // Preserve project-specific steps a repo appended to the managed `bun wb gen-code` (e.g. building extra deploy
  // assets) instead of discarding them; only the managed gen-code segment is wbfy's to
  // regenerate. An unparseable script is left alone rather than rewritten from a wrong parse.
  const genCodeScript = scripts['gen-code'];
  const segments = genCodeScript === undefined ? [] : splitScriptSegments(genCodeScript);
  const customSegments = segments?.filter((segment) => classifyScriptSegment(segment, scripts, true) === 'custom');
  if (customSegments) {
    scripts['gen-code'] = ['bun wb gen-code', ...customSegments].join(' && ');
  }
}

function shouldGenerateWbGenCodeScript(config: PackageConfig): boolean {
  return config.depending.blitz || config.depending.chakra || config.depending.genI18nTs || config.depending.prisma;
}

function appendFormatCodeCommand(formatScript: string | undefined): string {
  return formatScript ? `${formatScript} && bun run format-code` : 'bun run format-code';
}

async function normalizePublishedConfigPackageMetadata(
  config: PackageConfig,
  jsonObj: WritablePackageJson
): Promise<void> {
  if (!isPublishedWillboosterConfigsPackage(config)) return;

  const configMjsPath = path.resolve(config.dirPath, 'config.mjs');
  if (!fs.existsSync(configMjsPath)) return;

  jsonObj.type = 'module';

  const configDtsPath = path.resolve(config.dirPath, 'config.d.ts');
  if (!fs.existsSync(configDtsPath)) return;

  jsonObj.files = [...new Set([...(jsonObj.files ?? []), 'config.d.mts'])];
  // NodeNext resolves a relative `./config.mjs` import to `config.d.mts`, not
  // the package-level `types` field. Keep the published config importable from
  // package-local TypeScript linter settings.
  await runWithConcurrencyLimit(() =>
    fsUtil.generateFile(path.resolve(config.dirPath, 'config.d.mts'), configDmtsContent)
  );
}

const configDmtsContent = `export { default } from './config.js';
`;

async function addDependencyVersionsToPackageJson(
  config: PackageConfig,
  rootConfig: PackageConfig,
  jsonObj: WritablePackageJson,
  dependencyUpdates: DependencyUpdates,
  skipAddingDeps: boolean
): Promise<void> {
  const packageJsonDependencies = jsonObj.dependencies;
  const packageJsonDevDependencies = jsonObj.devDependencies;
  dependencyUpdates.dependencies = await addPackageJsonDependencies(
    config,
    rootConfig,
    jsonObj,
    packageJsonDependencies,
    [...dependencyUpdates.dependencies, ...getExistingManagedDependencies(packageJsonDependencies, jsonObj)],
    skipAddingDeps
  );
  dependencyUpdates.devDependencies = dependencyUpdates.devDependencies.filter((dep) => !packageJsonDependencies[dep]);
  dependencyUpdates.devDependencies = await addPackageJsonDependencies(
    config,
    rootConfig,
    jsonObj,
    packageJsonDevDependencies,
    [...dependencyUpdates.devDependencies, ...getExistingManagedDependencies(packageJsonDevDependencies, jsonObj)],
    skipAddingDeps
  );
}

function getExistingManagedDependencies(
  packageJsonDependencies: Partial<Record<string, string>>,
  jsonObj: PackageJson
): string[] {
  return Object.keys(packageJsonDependencies).filter(
    (dependency) =>
      managedDependencyNames.has(dependency) &&
      // A public package's `workspace:` specifier must never be re-managed via a registry install
      // (private ones are normalized to `workspace:*` later). This also covers running wbfy on a
      // monorepo SUBDIRECTORY, where the parent's workspaces are invisible and the workspace-map
      // guard in addPackageJsonDependencies cannot protect the specifier.
      (jsonObj.private || !packageJsonDependencies[dependency]?.startsWith('workspace:'))
  );
}

function removeEmptyDependencySections(jsonObj: PackageJson): void {
  for (const key of dependencySectionKeys) {
    const section = jsonObj[key];
    if (section && Object.keys(section).length === 0) {
      Reflect.deleteProperty(jsonObj, key);
    }
  }
}

async function installDependencyUpdates(
  config: PackageConfig,
  rootConfig: PackageConfig,
  jsonObj: PackageJson,
  dependencyUpdates: DependencyUpdates
): Promise<void> {
  if (config.doesContainPackageJson) {
    const dependencies = dependencyUpdates.dependencies.filter((dep) => !jsonObj.devDependencies?.[dep]);
    await installNpmDependencies(config, rootConfig, dependencies, false);

    const devDependencies = dependencyUpdates.devDependencies.filter((dep) => !jsonObj.dependencies?.[dep]);
    await installNpmDependencies(config, rootConfig, devDependencies, true);
  }

  const pythonPackageManager = getPythonPackageManager(config);
  if (pythonPackageManager && dependencyUpdates.pythonDevDependencies.length > 0) {
    const dependencies = [...new Set(dependencyUpdates.pythonDevDependencies)];
    await (pythonPackageManager === 'poetry'
      ? addDependencies('poetry', ['add', '--group', 'dev', ...dependencies], config.dirPath)
      : addDependencies('uv', ['add', '--dev', ...dependencies], config.dirPath));
  }
}

function getPythonPackageManager(config: PackageConfig): 'poetry' | 'uv' | undefined {
  if (config.doesContainUvLock) return 'uv';
  if (config.doesContainPoetryLock) return 'poetry';
}

function getPythonSetupCommand(packageManager: 'poetry' | 'uv'): string {
  if (packageManager === 'uv') return 'uv sync --frozen';
  // `mise which python` yields the single active interpreter path; `mise current python` can
  // print multiple space-separated versions (mise supports multi-version pins), which would pass
  // extra positional arguments to `poetry env use`. When mise is missing or python is
  // unconfigured, skip `poetry env use` and fall back to poetry's default interpreter instead of
  // aborting the chain.
  // The `|| true` covers only the mise resolution: a missing/unconfigured mise falls back to
  // poetry's default interpreter, while a failing `poetry env use` still aborts the chain.
  return 'poetry config virtualenvs.in-project true && { python_path="$(mise which python 2>/dev/null)" || true; } && { [ -z "$python_path" ] || poetry env use "$python_path"; } && poetry run pip install --upgrade pip && poetry install';
}

async function installNpmDependencies(
  config: PackageConfig,
  rootConfig: PackageConfig,
  dependencies: string[],
  dev: boolean
): Promise<void> {
  if (dependencies.length === 0) return;

  const dependencySpecifiers = [
    ...new Set(
      await Promise.all(dependencies.map((dependency) => getInstallDependencySpecifier(config, rootConfig, dependency)))
    ),
  ];
  await addDependencies('bun', ['add', ...(dev ? ['-D'] : []), '--exact', ...dependencySpecifiers], config.dirPath);
}

async function addDependencies(command: string, args: string[], dirPath: string): Promise<void> {
  // Not thrown, because the other dependencies and the rest of package.json can still be updated.
  if ((await spawnAndReturnStatus(command, args, dirPath)) !== 0)
    logger.failedSteps.add(`${command} add in ${dirPath}`);
}

async function addPackageJsonDependencies(
  config: PackageConfig,
  rootConfig: PackageConfig,
  jsonObj: WritablePackageJson,
  packageJsonDependencies: Partial<Record<string, string>>,
  dependencies: string[],
  skipAddingDeps: boolean
): Promise<string[]> {
  const dependenciesToInstall: string[] = [];
  for (const dependency of new Set(dependencies)) {
    // A private package whose monorepo contains this dependency as a workspace must reference it
    // via the workspace protocol: pinning a registry version makes Bun shadow the same-name
    // workspace and skip installing the workspace's own dependencies. (Published packages instead
    // pin a concrete version because `npm publish` rejects `workspace:*` specifiers — but an
    // EXISTING `workspace:` declaration is always kept: overwriting it with a registry release
    // would silently break the local workspace link.)

    // A declared `workspace:` specifier always wins, whether or not the workspace map sees the
    // package: running wbfy on a monorepo SUBDIRECTORY hides the parent's workspaces, so the map
    // alone cannot be trusted to detect a local workspace link.
    if (packageJsonDependencies[dependency]?.startsWith('workspace:')) {
      if (jsonObj.private) {
        packageJsonDependencies[dependency] = 'workspace:*';
      }
      continue;
    }
    if (jsonObj.private && getWorkspacePackageDirs(rootConfig).has(dependency)) {
      const existingSpecifier = packageJsonDependencies[dependency];
      if (!existingSpecifier || existingSpecifier.startsWith('workspace:')) {
        packageJsonDependencies[dependency] = 'workspace:*';
        continue;
      }
      // An existing CONCRETE pin on a workspace package is a deliberate choice and must not be
      // converted to the workspace protocol. Note the trade-off either way: npm (which
      // semantic-release's npm plugin shells out to) cannot parse `workspace:` specifiers, while
      // a registry pin makes a cold bun install shadow the workspace and skip its dependencies —
      // WillBooster/shared keeps `workspace:*` and strips the protocol on the CI checkout right
      // before releasing (scripts/stripWorkspaceProtocol.mjs). Fall through so a concrete pin
      // keeps being bumped like any managed dependency.
    }
    const shouldUpdateExistingDependency = await shouldUpdateExistingManagedDependency(
      config,
      rootConfig,
      dependency,
      packageJsonDependencies[dependency]
    );
    if (shouldUpdateExistingDependency) {
      const managedVersion = await getManagedDependencyVersion(config, rootConfig, dependency);
      if (shouldDowngradeAgeGatedManagedDependency(dependency, packageJsonDependencies[dependency], managedVersion)) {
        // `bun add dependency` preserves an existing exact pin, so write the age-cleared version
        // directly. The final repository-wide install refreshes the lockfile after every package
        // manifest has converged on the generated release-age policy.
        packageJsonDependencies[dependency] = managedVersion;
        continue;
      }
      dependenciesToInstall.push(dependency);
      if (!skipAddingDeps) continue;
    }
    if (
      packageJsonDependencies[dependency] &&
      !shouldUpdateExistingDependency &&
      packageJsonDependencies[dependency] !== '*'
    )
      continue;
    const latestVersion = await getManagedDependencyVersion(config, rootConfig, dependency);
    if (latestVersion === '*' && packageJsonDependencies[dependency]) continue;
    packageJsonDependencies[dependency] = latestVersion;
  }
  return dependenciesToInstall;
}

async function removeUnusedTsconfigBaseDependencies(
  config: PackageConfig,
  jsonObj: WritablePackageJson,
  usedDependencies: string[]
): Promise<void> {
  const usedDependencySet = new Set(usedDependencies);
  const existingTsconfigBaseDependencies = await getExistingTsconfigBaseDependencies(config);
  for (const dependency of managedTsconfigBaseDependencies) {
    if (usedDependencySet.has(dependency) || existingTsconfigBaseDependencies.has(dependency)) continue;
    // wbfy owns these base-config packages. Remove stale variants when repo
    // capabilities change, such as Next.js taking ownership of tsconfig.json.
    for (const section of getDependencySections(jsonObj)) {
      Reflect.deleteProperty(section, dependency);
    }
  }
}

async function getExistingTsconfigBaseDependencies(config: PackageConfig): Promise<Set<string>> {
  const existingTsconfigBaseDependencies = new Set<string>();
  const filePaths = await fg.glob('**/tsconfig*.json', {
    cwd: config.dirPath,
    dot: true,
    ignore: await getGlobIgnore(config.dirPath),
  });

  for (const filePath of filePaths) {
    const absoluteFilePath = path.resolve(config.dirPath, filePath);
    // TypeScript 7's native compiler dropped the in-process `parseConfigFileTextToJson`
    // helper, so parse the tsconfig into an AST and read its top-level `extends` directly.
    const source = await parseSourceFile(absoluteFilePath);
    if (!source) {
      console.warn(`Preserve managed @tsconfig dependencies because ${absoluteFilePath} could not be parsed.`);
      return new Set(managedTsconfigBaseDependencies);
    }
    for (const value of readTsconfigExtends(source)) {
      for (const dependency of managedTsconfigBaseDependencies) {
        if (value === dependency || value.startsWith(`${dependency}/`)) {
          existingTsconfigBaseDependencies.add(dependency);
        }
      }
    }
  }

  return existingTsconfigBaseDependencies;
}

/** Reads the top-level `extends` entries (a string or array of strings) from a parsed tsconfig. */
function readTsconfigExtends(source: ast.SourceFile): string[] {
  const values: string[] = [];
  for (const property of getTsconfigRootProperties(source)) {
    if (ast.isPropertyAssignment(property) && ast.isStringLiteral(property.name) && property.name.text === 'extends') {
      collectStringLiteralValues(property.initializer, values);
    }
  }
  return values;
}

function getTsconfigRootProperties(source: ast.SourceFile): readonly ast.ObjectLiteralElementLike[] {
  for (const statement of source.statements) {
    if (ast.isExpressionStatement(statement) && ast.isObjectLiteralExpression(statement.expression)) {
      return statement.expression.properties;
    }
  }
  return [];
}

function collectStringLiteralValues(node: ast.Expression, values: string[]): void {
  if (ast.isStringLiteral(node)) {
    values.push(node.text);
  } else if (ast.isArrayLiteralExpression(node)) {
    for (const element of node.elements) {
      collectStringLiteralValues(element, values);
    }
  }
}

function getDependencySections(jsonObj: PackageJson): Partial<Record<string, string>>[] {
  return dependencySectionKeys
    .map((key) => jsonObj[key])
    .filter((section): section is Partial<Record<string, string>> => !!section);
}

function getLatestDependencyVersion(dependency: string): Promise<string> {
  return latestDependencyVersionCache.getOrInsertComputed(dependency, getDependencyVersionFromNpm);
}

async function getDependencyVersionFromNpm(dependency: string): Promise<string> {
  if (!shouldApplyPackageAgeGate(dependency)) {
    return getRawDependencyVersionFromNpm(dependency);
  }

  return getLatestAgeGatedDependencyVersion(dependency);
}

async function getLatestAgeGatedDependencyVersion(dependency: string): Promise<string> {
  const times = await getNpmPackageTimes(dependency);
  const latestVersion = await getRawDependencyVersionFromNpm(dependency);
  if (latestVersion !== '*' && isPublishedBeforeAgeGate(times[latestVersion])) {
    return latestVersion;
  }

  return getStableVersionsDescending(times)[0] ?? '*';
}

function getStableVersionsDescending(times: Record<string, string>, applyAgeGate = true): string[] {
  const now = Date.now();
  return Object.entries(times)
    .filter(([version]) => semver.valid(version))
    .filter(([version]) => (semver.prerelease(version)?.length ?? 0) === 0)
    .filter(([, publishedAt]) => Number.isFinite(Date.parse(publishedAt)))
    .filter(([, publishedAt]) => !applyAgeGate || now - Date.parse(publishedAt) >= packageAgeGateMs)
    .toSorted(([versionA], [versionB]) => semver.rcompare(versionA, versionB))
    .map(([version]) => version);
}

function isPublishedBeforeAgeGate(publishedAt: string | undefined): boolean {
  if (!publishedAt) return false;
  const publishedTime = Date.parse(publishedAt);
  return Number.isFinite(publishedTime) && Date.now() - publishedTime >= packageAgeGateMs;
}

async function getNpmPackageTimes(dependency: string): Promise<Record<string, string>> {
  const packageName = dependency.replace(/@[^@/]+$/u, '');
  let times = npmPackageTimesCache.get(packageName);
  if (!times) {
    times = fetchNpmPackageTimes(packageName);
    npmPackageTimesCache.set(packageName, times);
  }
  const resolvedTimes = await times;
  // A failed lookup is not cached, so a later call retries it.
  if (!resolvedTimes) npmPackageTimesCache.delete(packageName);
  return resolvedTimes ?? {};
}

async function fetchNpmPackageTimes(packageName: string): Promise<Record<string, string> | undefined> {
  const stdout = await spawnAndReturnStdout(
    'npm',
    ['show', packageName, 'time', '--json', '--workspaces=false'],
    process.cwd()
  );
  if (!stdout) return;

  try {
    const parsed = JSON.parse(stdout) as Record<string, string> | [Record<string, string>];
    return Array.isArray(parsed) ? parsed[0] : parsed;
  } catch {
    // Treated as a failed lookup.
  }
}

function shouldApplyPackageAgeGate(dependency: string): boolean {
  // Keep pinning aligned with Bun's exemptions. wbfy's generated configuration can rely on the
  // current wb contract, so independently soaking or downgrading wb would pair new generated files
  // with an incompatible old CLI, and a temporarily exempted package must reach its security fix.
  // Only packages Bun itself gates may be selected from older tags.
  return !bunMinimumReleaseAgeExcludes.some((pattern) => doesPackagePatternMatch(pattern, dependency));
}

function doesPackagePatternMatch(pattern: string, dependency: string): boolean {
  if (pattern === dependency) return true;
  if (!pattern.includes('*')) return false;

  const escapedPattern = pattern.replaceAll(/[.+?^${}()|[\]\\]/gu, String.raw`\$&`).replaceAll('*', '.*');
  return new RegExp(`^${escapedPattern}$`, 'u').test(dependency);
}

async function getRawDependencyVersionFromNpm(dependency: string): Promise<string> {
  // No cache here: the only caller chain goes through getLatestDependencyVersion, which already
  // memoizes per dependency, so this can run at most once per dependency.
  return (
    (await spawnAndReturnStdout('npm', ['show', dependency, 'version', '--workspaces=false'], process.cwd())) || '*'
  );
}

async function getInstallDependencySpecifier(
  config: PackageConfig,
  rootConfig: PackageConfig,
  dependency: string
): Promise<string> {
  // TypeScript is version-capped in Blitz repositories on Next.js 15, so its install specifier must carry the
  // managed version — a bare `bun add` would install the incompatible latest.
  if (dependency === typescriptDependency && needsClassicTypeScript(config, rootConfig)) {
    return `${dependency}@${await getManagedDependencyVersion(config, rootConfig, dependency)}`;
  }
  return dependency;
}

/** Whether the package, or for a package that is no Blitz app the workspace root, is on Next.js 15, whose build cannot use TypeScript 7. */
function needsClassicTypeScript(config: PackageConfig, rootConfig: PackageConfig): boolean {
  return (getBlitzNextMajor(config) ?? getBlitzNextMajor(rootConfig)) === 15;
}

const workspacePackageDirsCache = new Map<string, Map<string, string>>();

/** Map from each workspace package's name to its directory (relative to the monorepo root). */
export function getWorkspacePackageDirs(rootConfig: PackageConfig): Map<string, string> {
  const cached = workspacePackageDirsCache.get(rootConfig.dirPath);
  if (cached) return cached;

  const workspaceDirsByName = new Map<string, string>();
  for (const packageJsonPath of getWorkspacePackageJsonPaths(rootConfig)) {
    try {
      const workspacePackageJson = JSON.parse(
        fs.readFileSync(path.resolve(rootConfig.dirPath, packageJsonPath), 'utf8')
      ) as PackageJson;
      if (workspacePackageJson.name) {
        workspaceDirsByName.set(workspacePackageJson.name, path.posix.dirname(packageJsonPath));
      }
    } catch {
      // ignore unparsable workspace package.json
    }
  }
  workspacePackageDirsCache.set(rootConfig.dirPath, workspaceDirsByName);
  return workspaceDirsByName;
}

async function shouldUpdateExistingManagedDependency(
  config: PackageConfig,
  rootConfig: PackageConfig,
  dependency: string,
  currentVersion: string | undefined
): Promise<boolean> {
  if (!currentVersion) return true;
  if (currentVersion === '*') return true;
  if (isWorkspaceProtocolRange(currentVersion)) return true;
  if (!managedDependencyNames.has(dependency)) return false;
  const managedVersion = await getManagedDependencyVersion(config, rootConfig, dependency);
  const currentValidVersion = semver.valid(currentVersion);
  // A TypeScript 7 pin in a Blitz repository on Next.js 15 is likewise incompatible (`next build`
  // fails — see getManagedDependencyVersion), so rewrite it to the
  // capped release instead of preserving it via the no-downgrade rule below. The pin may be a
  // RANGE (e.g. `^7.0.0`), which semver.valid rejects — judge the major from the range minimum.
  const currentTypescriptVersion =
    currentValidVersion ?? (semver.validRange(currentVersion) ? semver.minVersion(currentVersion)?.version : undefined);
  if (
    dependency === typescriptDependency &&
    needsClassicTypeScript(config, rootConfig) &&
    currentTypescriptVersion &&
    semver.major(currentTypescriptVersion) >= 7 &&
    semver.valid(managedVersion) &&
    isNewerPackageVersion(currentVersion, managedVersion)
  ) {
    return true;
  }
  // The generated bunfig applies the organization age gate even to exact pins. If a managed
  // third-party tool is newer than the newest release that cleared that gate, preserving the pin
  // produces a package.json that a fresh install without the old lockfile cannot resolve (notably
  // optimized Docker builds). Keep the no-downgrade policy only when the dependency is exempt from
  // the gate; age-gated managed tools must converge on the version the generated bunfig accepts.
  if (shouldDowngradeAgeGatedManagedDependency(dependency, currentVersion, managedVersion)) {
    return true;
  }
  // wbfy owns these tool dependencies, but applying wbfy should not downgrade a
  // repository that already pins a newer reviewed release when the org policy exempts it.
  return isNewerPackageVersion(managedVersion, currentVersion);
}

function shouldDowngradeAgeGatedManagedDependency(
  dependency: string,
  currentVersion: string | undefined,
  managedVersion: string
): currentVersion is string {
  if (!currentVersion) {
    return false;
  }
  const validCurrentVersion = semver.valid(currentVersion);
  const validManagedVersion = semver.valid(managedVersion);
  return (
    shouldApplyPackageAgeGate(dependency) &&
    validCurrentVersion !== null &&
    validManagedVersion !== null &&
    semver.gt(validCurrentVersion, validManagedVersion)
  );
}

// The newest TypeScript 6 release at the time the Blitz cap shipped; used only when the registry
// lookup for the actual newest pre-v7 release fails (see getManagedDependencyVersion).
const lastKnownPreV7TypescriptVersion = '6.0.3';

async function getManagedDependencyVersion(
  config: PackageConfig,
  rootConfig: PackageConfig,
  dependency: string
): Promise<string> {
  const latestVersion = await getLatestDependencyVersion(dependency);
  if (dependency === typescriptDependency && needsClassicTypeScript(config, rootConfig)) {
    // Next.js 15's build-time `verifyTypeScriptSetup` requires the classic
    // `typescript` compiler API; the TypeScript 7 `typescript` package is the tsgo binary
    // without that API, so `next build` aborts with "Failed to install required TypeScript
    // dependencies". Next.js 16 accepts tsgo. A failed registry lookup must resolve to a known-compatible release — falling back to latestVersion would reinstall the
    // incompatible TypeScript 7.
    const validLatestVersion = semver.valid(latestVersion);
    if (validLatestVersion && semver.major(validLatestVersion) < 7) return latestVersion;
    // The capped lookup must respect the age gate too: this version is written as an exact pin,
    // and Bun refuses to resolve one published inside the minimum-release-age window. There is no
    // ungated fallback — without publication metadata the age of a range result is unknown, so a
    // partial registry failure would otherwise write a version Bun then refuses to install.
    return (await getLatestAgeGatedVersionBelow(typescriptDependency, '7.0.0')) ?? lastKnownPreV7TypescriptVersion;
  }
  return latestVersion;
}

/**
 * The highest stable release below the bound that satisfies the package's release-age policy.
 */
async function getLatestAgeGatedVersionBelow(
  packageName: string,
  exclusiveUpperBound: string
): Promise<string | undefined> {
  return getStableVersionsDescending(
    await getNpmPackageTimes(packageName),
    shouldApplyPackageAgeGate(packageName)
  ).find((version) => semver.lt(version, exclusiveUpperBound));
}

function isNewerPackageVersion(candidateVersion: string, currentVersion: string): boolean {
  const validLatestVersion = semver.valid(candidateVersion);
  const validCurrentVersion = semver.valid(currentVersion);
  return !validLatestVersion || !validCurrentVersion || semver.gt(validLatestVersion, validCurrentVersion);
}

function isWorkspaceProtocolRange(version: string): boolean {
  return version.startsWith('workspace:');
}

function formatRepositoryForPackageJson(
  repository: PackageJson['repository'],
  existingRepository?: PackageJson['repository']
): PackageJson['repository'] {
  const normalizedRepository = normalizeRepositoryUrlForPackageJson(repository);
  if (normalizedRepository) {
    return buildNormalizedRepositoryForPackageJson(normalizedRepository, repository, existingRepository);
  }

  const normalizedExistingRepository = normalizeRepositoryUrlForPackageJson(existingRepository);
  if (normalizedExistingRepository) {
    return buildNormalizedRepositoryForPackageJson(normalizedExistingRepository, existingRepository);
  }

  return repository;
}

function normalizeRepositoryUrlForPackageJson(repository: PackageJson['repository']): string | undefined {
  if (typeof repository === 'string') {
    if (!repository.startsWith('github:')) return;

    const [owner, repo] = gitHubUtil.getOrgAndName(repository);
    if (!owner || !repo) return;
    return `git+https://github.com/${owner}/${repo}.git`;
  }

  const repositoryUrl = repository?.url;
  if (typeof repositoryUrl !== 'string') return;

  const matched = /^(?:git\+)?https:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?$/u.exec(repositoryUrl);
  if (!matched) return;

  const [, owner, repo] = matched;
  return `git+https://github.com/${owner}/${repo}.git`;
}

function buildNormalizedRepositoryForPackageJson(
  normalizedUrl: string,
  repository: PackageJson['repository'],
  existingRepository?: PackageJson['repository']
): PackageJson['repository'] {
  const repositoryObj =
    typeof repository === 'object'
      ? repository
      : typeof existingRepository === 'object'
        ? existingRepository
        : undefined;

  return {
    ...repositoryObj,
    type: 'git',
    url: normalizedUrl,
  };
}

export function generateScripts(config: PackageConfig, oldScripts: PackageJson.Scripts): Record<string, string> {
  const hasTypecheck = config.doesContainTypeScript || config.doesContainTypeScriptInPackages;
  const scripts: Record<string, string> = {
    // No `--bun`: its node->bun PATH shim leaks into every child process and breaks tools
    // requiring real Node.js (Playwright, wrangler, vinext).
    cleanup: 'bun wb lint --fix --format',
    format: `bun wb lint --format`,
    lint: `bun wb lint`,
    'lint-fix': 'bun wb lint --fix',
    test: 'bun wb test',
    typecheck: 'bun wb typecheck',
    verify: 'bun wb verify',
    'verify-full': 'bun wb verify --full',
  };
  if (config.isRoot) {
    applyTestOnCiScript(scripts, oldScripts);
  }
  applyTestScript(config, scripts, oldScripts);
  keepGeneratedScriptWrappers(scripts, oldScripts, ['test', 'verify-full']);
  applyDatabaseScripts(config, scripts, oldScripts, `bun ${getWbDatabaseCommand(config)}`);
  applyMiseTaskScripts(config, scripts, oldScripts, ['build', 'dev', 'start', 'test', 'typecheck']);
  if (!hasTypecheck) {
    delete scripts.typecheck;
  } else if (config.depending.pyright) {
    scripts.typecheck += ' && pyright';
  }
  return scripts;
}

// CI workflows (both the reusable test workflow and the self-contained variant for non-WillBooster
// repositories) prefer `test/ci` over `test`, so standardize it on `wb test-on-ci` at the root —
// `wb test-on-ci` already iterates workspace packages itself. Only the repository's own
// `--max-minutes` limit is carried over; any other script body is replaced.
function applyTestOnCiScript(scripts: Record<string, string>, oldScripts: PackageJson.Scripts): void {
  const canonicalScript = 'bun wb test-on-ci';
  const oldScript = oldScripts['test/ci'] ?? canonicalScript;
  if (oldScript === canonicalScript || /^bun wb test-on-ci --max-minutes \d+(?:\.\d+)?$/.test(oldScript)) {
    scripts['test/ci'] = oldScript;
    return;
  }
  console.warn(
    `Replacing the "test/ci" script (${JSON.stringify(oldScript)}) with "${canonicalScript}". Move its other test suites to "test/post" and its CI-only preparation to "test/ci-setup".`
  );
  scripts['test/ci'] = canonicalScript;
}

/**
 * `wb test` runs JavaScript/TypeScript test runners only, so replacing the `test` script of a
 * package written in another language (e.g. a Maven or an RSpec package in a polyglot monorepo)
 * silently drops its whole suite: the generated script then succeeds without running anything.
 * Such a package keeps its own `test` script; JS/TS packages are standardized as usual.
 */
function applyTestScript(
  config: PackageConfig,
  scripts: Record<string, string>,
  oldScripts: PackageJson.Scripts
): void {
  const oldScript = oldScripts.test?.trim();
  if (!oldScript || doesContainJsOrTs(config) || isGeneratedTestScript(oldScript)) return;
  scripts.test = oldScript;
}

/** Whether a script body is one of the KNOWN generated `wb test` invocations. */
function isGeneratedTestScript(script: string): boolean {
  return script.trim() === 'bun wb test';
}

/**
 * Keeps a script that CHAINS extra commands onto the generated one (e.g. a polyglot monorepo
 * appending its Maven and RSpec suites to `wb test`, which runs JavaScript/TypeScript runners
 * only). Such a wrapper still runs the generated command, so replacing it would silently drop the
 * repository's own steps. An unrecognized chained script is kept wholesale rather than losing
 * its project-owned commands.
 */
function keepGeneratedScriptWrappers(
  scripts: Record<string, string>,
  oldScripts: PackageJson.Scripts,
  scriptNames: string[]
): void {
  for (const scriptName of scriptNames) {
    const oldScript = oldScripts[scriptName]?.trim();
    const generatedScript = scripts[scriptName];
    if (!oldScript || !generatedScript || oldScript === generatedScript) continue;
    const headRegExp = new RegExp(
      `^${escapeRegExp(generatedScript).replaceAll(' ', String.raw`[ \t]+`)}(?=[ \\t]*(?:&&|\\|\\||;|\\n))`,
      'u'
    );
    // A newline separates shell commands just like &&, || and ;.
    if (headRegExp.test(oldScript)) {
      // A function replacement keeps `$`-shaped characters in the generated command literal.
      scripts[scriptName] = oldScript.replace(headRegExp, () => generatedScript);
    } else if (/(?:&&|\|\||;|\n)/u.test(oldScript)) {
      scripts[scriptName] = oldScript;
    }
  }
}

function applyDatabaseScripts(
  config: PackageConfig,
  scripts: Record<string, string>,
  oldScripts: PackageJson.Scripts,
  wbDbCommand: string
): void {
  if (!config.depending.prisma && !config.depending.drizzle) return;

  applyDatabaseScript(scripts, oldScripts, 'db-create-migration', `${wbDbCommand} migrate-dev`, 'migrate-dev');
  applyDatabaseScript(
    scripts,
    oldScripts,
    'db-migrate',
    `${wbDbCommand} migrate --check-idempotency`,
    'migrate --check-idempotency'
  );
  applyDatabaseScript(scripts, oldScripts, 'db-view', `${wbDbCommand} studio`, 'studio');
}

function applyDatabaseScript(
  scripts: Record<string, string>,
  oldScripts: PackageJson.Scripts,
  name: string,
  generatedScript: string,
  generatedArguments: string
): void {
  const oldScript = oldScripts[name];
  // Some repositories wrap migration commands to prepare SQLite directories,
  // fan out over tenants, or perform cleanup that wb cannot infer generically.
  const generatedBodies = [`bun wb db ${generatedArguments}`, `bun wb prisma ${generatedArguments}`];
  scripts[name] = oldScript && !generatedBodies.includes(oldScript.trim()) ? oldScript : generatedScript;
}

function getWbDatabaseCommand(config: PackageConfig): 'wb db' | 'wb prisma' {
  if (config.depending.prisma) return 'wb prisma';
  return 'wb db';
}

function isWbPackage(packageJson: PackageJson | undefined): boolean {
  return packageJson?.name === wbDependency;
}

function applyMiseTaskScripts(
  config: PackageConfig,
  scripts: Record<string, string>,
  oldScripts: PackageJson.Scripts,
  names: string[]
): void {
  for (const name of names) {
    if (!hasMiseTask(config, name)) continue;
    if (doesMiseTaskCallPackageScript(config, name)) continue;
    // Preserve a leading `KEY=VALUE ` env prefix (e.g. `MISE_ENV=test`) on an existing mise bridge.
    // Such a prefix is required for mise config environments (mise.<MISE_ENV>.toml), which are
    // selected from MISE_ENV *before* mise starts and cannot be switched from inside a task; dropping
    // it would silently run the task in the default environment.
    const envPrefix = extractMiseBridgeEnvPrefix(oldScripts[name], name);
    if (envPrefix === undefined && oldScripts[name] && !(name in scripts)) continue;
    scripts[name] = `${envPrefix ?? ''}mise run ${name}`;
  }
}

/**
 * Returns the leading `KEY=VALUE ` env-var prefix of an existing `mise run <name>` bridge script
 * (possibly an empty string when the bridge has no prefix), or `undefined` when the script is not a
 * mise bridge for the given task.
 */
function extractMiseBridgeEnvPrefix(script: unknown, name: string): string | undefined {
  if (typeof script !== 'string') return undefined;
  // Each assignment value may be double-quoted, single-quoted, or an unquoted run of non-whitespace,
  // so prefixes like `MISE_ENV="a b"` (whose value contains spaces) are matched instead of dropped.
  const match = new RegExp(String.raw`^((?:\w+=(?:"[^"]*"|'[^']*'|\S+)\s+)*)mise run ${escapeRegExp(name)}$`, 'u').exec(
    script.trim()
  );
  return match?.[1];
}

function hasMiseTask(config: PackageConfig, name: string): boolean {
  return Object.hasOwn(config.miseTasks, name);
}

function doesMiseTaskCallPackageScript(config: PackageConfig, name: string): boolean {
  const task = config.miseTasks[name];
  if (!task) return false;
  const packageManagers = ['bun', 'yarn', 'npm', 'pnpm'];
  return packageManagers.some((packageManager) =>
    new RegExp(String.raw`\b${packageManager}\s+(?:run\s+)?${escapeRegExp(name)}(?![a-zA-Z0-9_\-:.])`, 'u').test(task)
  );
}
