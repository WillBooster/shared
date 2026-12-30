import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

import { getGlobIgnore } from '@willbooster/shared-lib-node/src';
import { escapeRegExp, findWillBoosterOrganization } from '@willbooster/shared-lib/src';
import { parse as parseToml } from '@willbooster/toml';
import fg from 'fast-glob';
import type { PackageJson } from 'type-fest';
import { z } from 'zod';

import {
  getAnonymousOctokit,
  getOctokit,
  gitHubUtil,
  hasGitHubToken,
  isGitHubPermissionOrVisibilityError,
} from './utils/githubUtil.js';
import { classifyScriptSegment, splitScriptSegments } from './utils/managedScriptSegment.js';
import { spawnAndReturnStdout } from './utils/spawnUtil.js';
import { getWorkspacePackageJsonPaths, getWorkspaceSubDirPaths } from './utils/workspaceUtil.js';

export interface PackageConfig {
  dirPath: string;
  dockerfile: string;
  isRoot: boolean;
  isPublicRepo: boolean;
  // Whether isPublicRepo comes from an actual GitHub API response: a failed lookup (offline,
  // rate-limited, bad credential) collapses to isPublicRepo=false, which visibility-sensitive
  // generators must not mistake for a confirmed private repository.
  isRepoVisibilityKnown: boolean;
  isFork: boolean;
  isReferredByOtherRepo: boolean;
  repository?: string;
  repoAuthor?: string;
  repoName?: string;
  isWillBoosterRepo: boolean;
  isCloudflare: boolean;
  /** Whether the package owns a Worker that still has only a wrangler config, which wbfy refuses. */
  doesContainWranglerConfig: boolean;
  /** Whether the package owns a Worker configured for the cf CLI (`cloudflare.config.ts`). */
  doesContainCloudflareConfig: boolean;
  isRailway: boolean;
  isEsmPackage: boolean;
  isWillBoosterConfigs: boolean;
  /** Directories containing Cargo.toml (relative to dirPath, root-most first). Empty if the repo has no Rust code. */
  cargoTomlDirPaths: string[];
  doesContainSubPackageJsons: boolean;
  doesContainDockerfile: boolean;
  doesContainGemfile: boolean;
  doesContainGoMod: boolean;
  doesContainPackageJson: boolean;
  doesContainPoetryLock: boolean;
  doesContainUvLock: boolean;
  /** Whether a Python lockfile (poetry.lock / uv.lock) exists anywhere in the directory tree. */
  doesContainPythonLockAnywhere: boolean;
  doesContainPomXml: boolean;
  /** Whether a Maven pom.xml exists anywhere in the directory tree. */
  doesContainPomXmlAnywhere: boolean;
  doesContainPubspecYaml: boolean;
  /** Whether a Slidev deck (`*.slidev.md`) exists anywhere in the directory tree. */
  doesContainSlidevMd: boolean;
  doesContainTauriConfig: boolean;
  doesContainTauriConfigInPackages: boolean;
  doesContainTemplateYaml: boolean;
  doesContainVscodeSettingsJson: boolean;
  doesContainJavaScript: boolean;
  doesContainTypeScript: boolean;
  doesContainJsxOrTsx: boolean;
  doesContainJava: boolean;
  doesContainJavaScriptInPackages: boolean;
  doesContainTypeScriptInPackages: boolean;
  doesContainJsxOrTsxInPackages: boolean;
  doesContainJavaInPackages: boolean;

  depending: {
    blitz: boolean;
    firebase: boolean;
    genI18nTs: boolean;
    litestream: boolean;
    next: boolean;
    playwrightTest: boolean;
    playwrightRuntime: boolean;
    prisma: boolean;
    pyright: boolean;
    react: boolean;
    reactNative: boolean;
    semanticRelease: boolean;
    slidev: boolean;
    storybook: boolean;
    tauri: boolean;
    vinext: boolean;
    vite: boolean;
    wb: boolean;
    willboosterSharedLib: boolean;
    chakra: boolean;
    drizzle: boolean;
  };
  release: {
    branches: string[];
    /** The plugin names listed in the semantic-release config. */
    plugins: string[];
    npm: boolean;
    /**
     * An explicit npm-publishing plugin entry publishes the root manifest itself
     * (no pkgRoot redirection and npmPublish not disabled).
     */
    npmPublishesRoot: boolean;
  };
  miseTasks: Record<string, string>;
  packageJson?: PackageJson;
  wbfyConfig?: WbfyConfig;
}

type WbfyConfig = z.infer<typeof wbfyConfigSchema>;

const wbfyConfigSchema = z.strictObject({
  typos: z
    .strictObject({
      all: z.record(z.string(), z.string()).optional(),
      doc: z.record(z.string(), z.string()).optional(),
      ts: z.record(z.string(), z.string()).optional(),
      text: z.record(z.string(), z.string()).optional(),
    })
    .optional(),
});

// wb's main export takes the options of @semantic-release/npm; its release plugin publishes the npm package in its
// required pkgRoot.
const npmPublishingReleasePlugins = new Set([
  '@semantic-release/npm',
  '@willbooster/wb',
  '@willbooster/wb/release-plugin',
]);

/**
 * The semantic-release config files wbfy expects, in cosmiconfig's resolution order (the leading
 * package.json entry is checked by the caller). wbfy generates .releaserc.json; the other spellings
 * are listed only to detect a hand-written config, whose format JSON.parse cannot read and whose
 * plugin list is therefore statically uninspectable.
 */
const semanticReleaseConfigSearchPlaces: { fileName: string; jsonParseable: boolean }[] = [
  { fileName: '.releaserc', jsonParseable: true },
  { fileName: '.releaserc.json', jsonParseable: true },
  { fileName: '.releaserc.yaml', jsonParseable: false },
  { fileName: '.releaserc.yml', jsonParseable: false },
  { fileName: '.releaserc.js', jsonParseable: false },
  { fileName: 'release.config.js', jsonParseable: false },
];

export async function getPackageConfig(
  dirPath: string,
  options?: { isRoot?: boolean }
): Promise<PackageConfig | undefined> {
  const packageJsonPath = path.resolve(dirPath, 'package.json');
  try {
    const doesContainPackageJson = fs.existsSync(packageJsonPath);
    const packageJson = doesContainPackageJson
      ? (JSON.parse(fs.readFileSync(packageJsonPath, 'utf8')) as PackageJson)
      : {};

    const release = await readReleaseSettings(dirPath, packageJson);
    // Without an explicit plugin list, semantic-release's default list applies, which includes
    // @semantic-release/npm.
    const usesSemanticRelease = !!(
      packageJson.devDependencies?.['semantic-release'] ||
      release.branches.length > 0 ||
      release.plugins.length > 0 ||
      release.pluginsAreUnknown
    );

    // The caller may classify explicitly (index.ts passes false for every discovered workspace,
    // including non-packages/* layouts such as apps/*); the heuristic classifies the CLI entry
    // path itself, so `wbfy <repo>/packages/<app>` and `wbfy <repo>/apps/<app>` keep their child
    // classification.
    const isRoot = options?.isRoot ?? !isWorkspaceOfEnclosingRoot(dirPath);

    // Fetch visibility for the CLI entry even when it is a workspace child (`wbfy
    // <repo>/packages/<app>`): generators read isPublicRepo from their rootConfig parameter,
    // which IS the child config in that invocation, so a stub `false` there would drop the
    // public-repo publishConfig handling. Discovered children (options.isRoot === false) still
    // skip the fetch — they inherit the enclosing root's visibility via rootConfig instead.
    const repoInfo = options?.isRoot === false ? undefined : await fetchRepoInfo(dirPath, packageJson);
    const dockerfile = await readDockerfile(dirPath);
    const wbfyConfig = options?.isRoot === false ? undefined : readWbfyConfig(dirPath);
    const [repoAuthor, repoName] = await resolveRepoIdentity(dirPath, packageJson, repoInfo);
    // Built from the RESOLVED identity so workspace packages and offline runs also get it; consumers derive
    // the owner from this field (e.g. to set `author`).
    const repository = repoAuthor && repoName ? `github:${repoAuthor}/${repoName}` : undefined;
    // Tauri officially supports JSON, JSON5, and TOML configuration formats.
    const doesContainTauriConfig = ['tauri.conf.json', 'tauri.conf.json5', 'Tauri.toml'].some((fileName) =>
      fs.existsSync(path.resolve(dirPath, 'src-tauri', fileName))
    );
    const globIgnore = await getGlobIgnore(dirPath);
    const containsAnyInDir = (pattern: string): boolean => containsAny(pattern, dirPath, globIgnore);
    // Root-level "InPackages" signals must see every declared workspace layout (e.g. apps/*), not
    // just the conventional packages/* directory, so scan each discovered workspace directory.
    const workspaceSubDirs = await Promise.all(
      getWorkspaceSubDirPaths({
        dirPath,
        packageJson,
        doesContainSubPackageJsons: containsAnyInDir('packages/*/package.json'),
      }).map(async (workspaceSubDirPath) => ({
        dirPath: workspaceSubDirPath,
        globIgnore: await getGlobIgnore(workspaceSubDirPath),
      }))
    );
    const containsAnyInWorkspaces = (pattern: string): boolean =>
      workspaceSubDirs.some((workspaceSubDir) =>
        containsAny(pattern, workspaceSubDir.dirPath, workspaceSubDir.globIgnore)
      );
    const doesContainCloudflareConfig = fs.existsSync(path.resolve(dirPath, 'cloudflare.config.ts'));
    // A package converted with `cf migrate` no longer reads the wrangler config it may still hold.
    const doesContainWranglerConfig = !doesContainCloudflareConfig && detectWranglerConfig(dirPath);
    const workflowContents = readWorkflowFileContents(dirPath);
    const importsPlaywrightAtRuntime = detectPlaywrightRuntimeImport(dirPath, globIgnore);
    const config: PackageConfig = {
      dirPath,
      dockerfile,
      isRoot,
      isPublicRepo: repoInfo?.private === false,
      isRepoVisibilityKnown: typeof repoInfo?.private === 'boolean',
      isFork: repoInfo?.fork === true,
      isReferredByOtherRepo: !!packageJson.files,
      repository,
      repoAuthor,
      repoName,
      isWillBoosterRepo: !!repository && !!findWillBoosterOrganization(repoAuthor),
      isCloudflare: detectCloudflare(
        packageJson,
        doesContainWranglerConfig || doesContainCloudflareConfig,
        workflowContents
      ),
      doesContainWranglerConfig,
      doesContainCloudflareConfig,
      isRailway: detectRailway(dirPath, packageJson, workflowContents),
      isEsmPackage: packageJson.type === 'module',
      isWillBoosterConfigs: detectIsWillBoosterConfigs(dirPath, packageJsonPath, repoName),
      cargoTomlDirPaths: findCargoTomlDirPaths(dirPath, globIgnore),
      // Also honor declared workspace patterns beyond packages/* (e.g. apps/*): treating an
      // apps/*-only monorepo as a plain package would delete its `workspaces` declaration in
      // generatePackageJson and skip monorepo-only conventions such as root `private: true`.
      doesContainSubPackageJsons: containsAnyInDir('packages/**/package.json') || workspaceSubDirs.length > 0,
      doesContainDockerfile: !!dockerfile || fs.existsSync(path.resolve(dirPath, 'docker-compose.yml')),
      doesContainGemfile: fs.existsSync(path.resolve(dirPath, 'Gemfile')),
      doesContainGoMod: fs.existsSync(path.resolve(dirPath, 'go.mod')),
      doesContainPackageJson,
      doesContainPoetryLock: fs.existsSync(path.resolve(dirPath, 'poetry.lock')),
      doesContainUvLock: fs.existsSync(path.resolve(dirPath, 'uv.lock')),
      // Recursive like doesContainJava: multi-language repositories keep language directories
      // (e.g. Python tooling or Maven modules) outside the root and outside declared workspaces.
      doesContainPythonLockAnywhere: containsAnyInDir('**/{poetry.lock,uv.lock}'),
      doesContainPomXml: fs.existsSync(path.resolve(dirPath, 'pom.xml')),
      doesContainPomXmlAnywhere: containsAnyInDir('**/pom.xml'),
      doesContainPubspecYaml: fs.existsSync(path.resolve(dirPath, 'pubspec.yaml')),
      doesContainSlidevMd: containsAnyInDir('**/*.slidev.md'),
      doesContainTauriConfig,
      doesContainTauriConfigInPackages: containsAnyInWorkspaces(
        'src-tauri/{tauri.conf.json,tauri.conf.json5,Tauri.toml}'
      ),
      doesContainTemplateYaml: fs.existsSync(path.resolve(dirPath, 'template.yaml')),
      doesContainVscodeSettingsJson: fs.existsSync(path.resolve(dirPath, '.vscode', 'settings.json')),
      doesContainJavaScript: containsAnyInDir('{app,src,test,scripts}/**/*.{cjs,mjs,js,jsx}'),
      doesContainTypeScript: containsAnyInDir('{app,src,test,scripts}/**/*.{cts,mts,ts,tsx}'),
      doesContainJsxOrTsx: containsAnyInDir('{app,src,test}/**/*.{t,j}sx'),
      doesContainJava: containsAnyInDir('**/*.java'),
      doesContainJavaScriptInPackages: containsAnyInWorkspaces('{app,src,test,scripts}/**/*.{cjs,mjs,js,jsx}'),
      doesContainTypeScriptInPackages: containsAnyInWorkspaces('{app,src,test,scripts}/**/*.{cts,mts,ts,tsx}'),
      doesContainJsxOrTsxInPackages: containsAnyInWorkspaces('{app,src,test}/**/*.{t,j}sx'),
      doesContainJavaInPackages: containsAnyInWorkspaces('**/*.java'),
      depending: detectDependencies(packageJson, {
        litestream: dockerfile.includes('install-litestream.sh'),
        playwrightRuntime: importsPlaywrightAtRuntime,
        semanticRelease: usesSemanticRelease,
        tauriConfig: doesContainTauriConfig,
      }),
      release: {
        branches: release.branches,
        plugins: release.plugins,
        npm: release.pluginsAreExplicit
          ? release.plugins.some((pluginName) => npmPublishingReleasePlugins.has(pluginName)) ||
            release.pluginsAreUnknown
          : usesSemanticRelease,
        npmPublishesRoot: release.npmPluginPublishesRoot,
      },
      miseTasks: await readMiseTasks(dirPath),
      packageJson,
      wbfyConfig,
    };
    if (isProjectDir(config)) return config;
  } catch {
    // do nothing
  }
}

type ReleaseConfig =
  | {
      branches?: unknown;
      plugins?: (string | [string, Record<string, unknown>])[];
      extends?: unknown;
    }
  | undefined;

interface ReleaseSettings {
  branches: string[];
  plugins: string[];
  pluginsAreExplicit: boolean;
  // A JS/YAML/TS config or an `extends` preset makes the effective plugin list statically
  // uninspectable (mirrors readExplicitSemanticReleasePlugins in wb's release.ts). Treating it as
  // unknown keeps `release.npm` conservatively true, so applyPackageJsonConventions never forces
  // `private: true` on a monorepo that actually publishes to npm.
  pluginsAreUnknown: boolean;
  npmPluginPublishesRoot: boolean;
}

// A symbol, so that no value parsed from a config file can equal it.
const UNINSPECTABLE = Symbol('uninspectable');

async function readReleaseSettings(dirPath: string, packageJson: PackageJson): Promise<ReleaseSettings> {
  const settings: ReleaseSettings = {
    branches: [],
    plugins: [],
    pluginsAreExplicit: false,
    pluginsAreUnknown: false,
    npmPluginPublishesRoot: false,
  };
  try {
    const releaseConfig = await readReleaseConfig(dirPath, packageJson);
    if (releaseConfig === UNINSPECTABLE) {
      settings.pluginsAreUnknown = true;
      return settings;
    }
    // semantic-release accepts a scalar branch or branch objects ({ name, prerelease, ... });
    // normalize to plain branch names for consumers such as the workflow generator.
    const rawBranches = releaseConfig?.branches;
    settings.branches = (Array.isArray(rawBranches) ? rawBranches : rawBranches === undefined ? [] : [rawBranches])
      .map((branch: unknown) =>
        typeof branch === 'string' ? branch : (branch as { name?: unknown } | undefined)?.name
      )
      .filter((branchName): branchName is string => typeof branchName === 'string');
    if (Array.isArray(releaseConfig?.plugins)) {
      settings.pluginsAreExplicit = true;
      for (const pluginEntry of releaseConfig.plugins) {
        const [pluginName, pluginOptions] = Array.isArray(pluginEntry) ? pluginEntry : [pluginEntry, undefined];
        if (typeof pluginName !== 'string') continue;
        settings.plugins.push(pluginName);
        settings.npmPluginPublishesRoot ||= doesReleasePluginPublishRoot(dirPath, pluginName, pluginOptions);
      }
    } else if (releaseConfig && releaseConfig.extends !== undefined) {
      settings.pluginsAreUnknown = true;
    }
  } catch {
    settings.pluginsAreUnknown = true;
  }
  return settings;
}

/**
 * Reads the semantic-release config that cosmiconfig would load, whose FIRST existing search place
 * wins, or UNINSPECTABLE when that place is not JSON.
 */
async function readReleaseConfig(
  dirPath: string,
  packageJson: PackageJson
): Promise<ReleaseConfig | typeof UNINSPECTABLE> {
  // cosmiconfig searches package.json's `release` key BEFORE any rc/config file
  // (semantic-release uses cosmiconfig's default searchPlaces).
  const releaseConfig = (packageJson as { release?: ReleaseConfig }).release;
  if (releaseConfig !== undefined) return releaseConfig;
  for (const { fileName, jsonParseable } of semanticReleaseConfigSearchPlaces) {
    const releasercPath = path.resolve(dirPath, fileName);
    if (!fs.existsSync(releasercPath)) continue;
    if (!jsonParseable) return UNINSPECTABLE;
    // `.releaserc` and `.config/releaserc` may also hold YAML; a JSON.parse failure is caught by
    // the caller and marks the plugin list unknown instead of silently reporting "no plugins".
    return JSON.parse(await fsp.readFile(releasercPath, 'utf8')) as ReleaseConfig;
  }
  return undefined;
}

function doesReleasePluginPublishRoot(
  dirPath: string,
  pluginName: string,
  pluginOptions: Record<string, unknown> | undefined
): boolean {
  if (!npmPublishingReleasePlugins.has(pluginName)) return false;
  // With pkgRoot the plugin publishes another manifest (it resolves pkgRoot against the
  // repo root, so `.` and `./` both mean the root itself), and
  // npmPublish: false disables publishing entirely; only the remaining shape proves the
  // ROOT is published.
  const pkgRoot = pluginOptions?.pkgRoot;
  return (
    (pluginName === '@willbooster/wb/release-plugin' || pluginOptions?.npmPublish !== false) &&
    (pkgRoot === undefined || (typeof pkgRoot === 'string' && path.resolve(dirPath, pkgRoot) === path.resolve(dirPath)))
  );
}

async function readDockerfile(dirPath: string): Promise<string> {
  try {
    return await fsp.readFile(path.resolve(dirPath, 'Dockerfile'), 'utf8');
  } catch {
    return '';
  }
}

/** Throws when `wbfy.json` is invalid, which the CLI reports before changing anything. */
export function readWbfyConfig(dirPath: string): WbfyConfig | undefined {
  const wbfyConfigPath = path.resolve(dirPath, 'wbfy.json');
  if (!fs.existsSync(wbfyConfigPath)) return undefined;
  return wbfyConfigSchema.parse(JSON.parse(fs.readFileSync(wbfyConfigPath, 'utf8')));
}

async function resolveRepoIdentity(
  dirPath: string,
  packageJson: PackageJson,
  repoInfo: Record<string, unknown> | undefined
): Promise<[string | undefined, string | undefined]> {
  const repoFullName = typeof repoInfo?.full_name === 'string' ? repoInfo.full_name : undefined;
  const [repoAuthor, repoName] = repoFullName?.split('/') ?? [];
  if (repoAuthor && repoName) return [repoAuthor, repoName];
  // Only the root fetches repo info, and that fetch needs network and a token, so identity-derived
  // flags would otherwise be false for every workspace package and for every offline or
  // rate-limited run. The git remote answers the same question locally, for every package.
  return resolveLocalRepoIdentity(dirPath, packageJson);
}

function detectDependencies(
  packageJson: PackageJson,
  detected: { litestream: boolean; playwrightRuntime: boolean; semanticRelease: boolean; tauriConfig: boolean }
): PackageConfig['depending'] {
  const dependencies = packageJson.dependencies ?? {};
  const devDependencies = packageJson.devDependencies ?? {};
  return {
    blitz: !!dependencies.blitz,
    chakra: !!devDependencies['@chakra-ui/cli'],
    drizzle: !!dependencies['drizzle-orm'] || !!devDependencies['drizzle-kit'],
    firebase: !!devDependencies['firebase-tools'],
    genI18nTs: !!dependencies['gen-i18n-ts'] || !!devDependencies['gen-i18n-ts'],
    litestream: detected.litestream,
    react: !!dependencies.react,
    next: !!dependencies.next,
    // A bare `playwright` is a library, e.g. the provider of `@vitest/browser-playwright`.
    playwrightTest: !!dependencies['@playwright/test'] || !!devDependencies['@playwright/test'],
    playwrightRuntime: detected.playwrightRuntime,
    prisma: !!dependencies['@prisma/client'] || !!devDependencies.prisma,
    pyright: !!devDependencies.pyright,
    reactNative: !!dependencies['react-native'],
    semanticRelease: detected.semanticRelease,
    slidev: !!dependencies['@slidev/cli'] || !!devDependencies['@slidev/cli'],
    storybook: !!devDependencies['@storybook/react'],
    tauri:
      !!dependencies['@tauri-apps/api'] ||
      !!devDependencies['@tauri-apps/api'] ||
      !!dependencies['@tauri-apps/cli'] ||
      !!devDependencies['@tauri-apps/cli'] ||
      detected.tauriConfig,
    vinext: !!dependencies.vinext || !!devDependencies.vinext,
    vite: !!dependencies.vite || !!devDependencies.vite,
    wb: !!dependencies['@willbooster/wb'] || !!devDependencies['@willbooster/wb'],
    willboosterSharedLib: Object.keys({ ...dependencies, ...devDependencies }).some((name) =>
      name.startsWith('@willbooster/shared-lib')
    ),
  };
}

function isProjectDir(config: PackageConfig): boolean {
  return (
    config.doesContainGemfile ||
    config.doesContainGoMod ||
    config.doesContainPackageJson ||
    config.doesContainPoetryLock ||
    config.doesContainUvLock ||
    config.doesContainPomXml ||
    config.doesContainPubspecYaml ||
    config.doesContainTauriConfig ||
    config.doesContainTemplateYaml ||
    // A repository can legitimately contain only documentation. Its Git metadata is enough to
    // establish that the CLI target is a project root; requiring a language manifest here would
    // make wbfy unable to create the package.json that it manages for such repositories. Both
    // ordinary checkouts (`.git` directory) and worktrees (`.git` file) satisfy this check.
    (config.isRoot && fs.existsSync(path.resolve(config.dirPath, '.git')))
  );
}

/**
 * Tells whether `wb gen-code` generates `.cloudflare/types` for the package: it runs `cf workers types` only for a
 * package that owns a `cloudflare.config.ts` and depends on cf itself.
 */
export function generatesCfWorkerTypes(
  config: Pick<PackageConfig, 'doesContainCloudflareConfig' | 'packageJson'>
): boolean {
  const { dependencies, devDependencies } = config.packageJson ?? {};
  return config.doesContainCloudflareConfig && !!(dependencies?.cf ?? devDependencies?.cf);
}

/**
 * The packages whose Worker is still configured only by a wrangler config. wbfy installs the
 * latest wb, which serves and deploys a Worker only through the cf CLI and `cloudflare.config.ts`,
 * so applying it to such a repository would break its start, test, type generation, and deploy.
 */
export function findUnconvertedWorkerDirPaths(allPackageConfigs: PackageConfig[]): string[] {
  return allPackageConfigs.filter((config) => config.doesContainWranglerConfig).map((config) => config.dirPath);
}

/** Tells why wbfy cannot normalize the package's code-generation scripts, if it cannot. */
export function getGenCodeScriptError(config: Pick<PackageConfig, 'packageJson'>): string | undefined {
  const scripts = config.packageJson?.scripts ?? {};
  for (const [name, script] of Object.entries(scripts)) {
    if (script === undefined) continue;
    const segments = splitScriptSegments(script);
    const hasNonCanonicalWbGenCode = segments?.some((segment) => {
      const normalized = segment.trim().replaceAll(/\s+/gu, ' ');
      return (
        /^(?:(?:bun|bunx)(?: --bun)?(?: run)? )?wb gen-code$/u.test(normalized) &&
        classifyScriptSegment(segment, scripts, true) === 'custom'
      );
    });
    if (hasNonCanonicalWbGenCode) return `${name} must use the canonical bun wb gen-code command`;
  }
  // Only `bun run <script>` is recognized as a wrapper; another runner spelling would get a managed
  // generation appended next to it and run every generator twice per install. Without a gen-code
  // pipeline nothing is appended, so the spelling is irrelevant there.
  for (const segment of splitScriptSegments(scripts.postinstall ?? '') ?? []) {
    const scriptName = /^(?:bun|bunx)(?:\s+--bun)?(?:\s+run)?\s+(\S+)$/u.exec(segment)?.[1];
    const target = scriptName === undefined ? undefined : scripts[scriptName];
    if (
      target !== undefined &&
      segment !== `bun run ${scriptName}` &&
      (scripts['gen-code'] !== undefined || target.includes('wb gen-code'))
    ) {
      return `postinstall must invoke the ${scriptName} script as bun run ${scriptName}`;
    }
  }
  if (
    /(?:^|&&)\s*(?:npm|npx|pnpm|yarn)\s+(?:run(?:-script)?\s+)?(?:gen-code|wb\s+gen-code)\s*(?:&&|$)/u.test(
      scripts.postinstall ?? ''
    )
  ) {
    return 'postinstall must use bun wb gen-code instead of a non-Bun gen-code runner';
  }
}

/** Tells whether the directory holds the config of a Worker that has not been converted with `cf migrate`. */
function detectWranglerConfig(dirPath: string): boolean {
  return ['wrangler.jsonc', 'wrangler.json', 'wrangler.toml'].some((fileName) =>
    fs.existsSync(path.resolve(dirPath, fileName))
  );
}

/**
 * Detects whether dirPath belongs to the willbooster-configs repository. Prefers the authoritative
 * GitHub repo name, which is immune to the local directory layout. That name is fetched only for the
 * root, so sub-packages (and offline roots) walk up to the nearest git root and match its directory
 * name: a sibling repo cloned under a parent directory named willbooster-configs stops at its own
 * `.git`, so it is not misclassified. The path segment remains a last resort when no git root exists.
 */
function detectIsWillBoosterConfigs(dirPath: string, packageJsonPath: string, repoName: string | undefined): boolean {
  if (repoName) return repoName.toLowerCase() === 'willbooster-configs';
  let current = path.resolve(dirPath);
  while (current !== path.dirname(current)) {
    if (fs.existsSync(path.join(current, '.git'))) {
      return path.basename(current).toLowerCase() === 'willbooster-configs';
    }
    current = path.dirname(current);
  }
  return packageJsonPath.toLowerCase().includes('/willbooster-configs/');
}

function detectCloudflare(packageJson: PackageJson, ownsWorker: boolean, workflowContents: string[]): boolean {
  const scripts = packageJson.scripts;
  if (scripts && Object.values(scripts).some((script) => typeof script === 'string' && script.includes('wrangler'))) {
    return true;
  }

  if (ownsWorker) {
    return true;
  }

  return workflowContents.some((content) => /cloudflare|wrangler/iu.test(content));
}

function detectRailway(dirPath: string, packageJson: PackageJson, workflowContents: string[]): boolean {
  const scripts = packageJson.scripts;
  if (scripts && Object.values(scripts).some((script) => typeof script === 'string' && script.includes('railway'))) {
    return true;
  }

  if (
    fs.existsSync(path.resolve(dirPath, '.railwayignore')) ||
    fs.existsSync(path.resolve(dirPath, 'railway.json')) ||
    fs.existsSync(path.resolve(dirPath, 'railway.toml')) ||
    fs.existsSync(path.resolve(dirPath, '.railway', 'railway.ts'))
  ) {
    return true;
  }

  return workflowContents.some((content) => /railway/iu.test(content));
}

/** Contents of the readable .github/workflows YAML files, read once for every detector needing them. */
function readWorkflowFileContents(dirPath: string): string[] {
  const workflowsPath = path.resolve(dirPath, '.github', 'workflows');
  try {
    return fs
      .readdirSync(workflowsPath)
      .filter((fileName) => /\.ya?ml$/iu.test(fileName))
      .flatMap((fileName) => {
        try {
          return [fs.readFileSync(path.join(workflowsPath, fileName), 'utf8')];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}

async function readMiseTasks(dirPath: string): Promise<Record<string, string>> {
  const tasks: Record<string, string> = {};
  for (const fileName of ['mise.toml', '.mise.toml']) {
    const filePath = path.resolve(dirPath, fileName);
    try {
      const settings = parseToml(await fsp.readFile(filePath, 'utf8')) as { tasks?: Record<string, unknown> };
      for (const [name, value] of Object.entries(settings.tasks ?? {})) {
        tasks[name] = readMiseTaskCommand(value);
      }
    } catch {
      // Missing or temporarily invalid mise files should not block other wbfy generators.
    }
  }
  return tasks;
}

function readMiseTaskCommand(value: unknown): string {
  if (typeof value === 'string') return value;
  // Preserve array-form mise commands so recursion checks can still see package script calls.
  if (Array.isArray(value)) return value.filter((command): command is string => typeof command === 'string').join('\n');
  if (value && typeof value === 'object') return readMiseTaskCommand((value as { run?: unknown }).run);
  return '';
}

/**
 * Whether dirPath is a child workspace of an enclosing monorepo root: either the conventional
 * `<root>/packages/<name>` layout, or a directory matching a workspace pattern declared by an
 * ancestor package.json (patterns may be arbitrarily deep, e.g. `examples/**`). The walk stops
 * at the first git repository boundary so an unrelated enclosing repository's workspaces can
 * never reclassify an independent repository as a child.
 */
function isWorkspaceOfEnclosingRoot(dirPath: string): boolean {
  const resolvedDirPath = path.resolve(dirPath);
  // A directory with its own .git is a repository in its own right, never a child workspace —
  // checked FIRST so an independent repository under some `packages/` directory stays a root.
  if (fs.existsSync(path.resolve(resolvedDirPath, '.git'))) return false;
  if (
    path.basename(path.resolve(resolvedDirPath, '..')) === 'packages' &&
    fs.existsSync(path.resolve(resolvedDirPath, '..', '..', 'package.json'))
  ) {
    return true;
  }
  for (
    let candidateRootDirPath = path.dirname(resolvedDirPath);
    ;
    candidateRootDirPath = path.dirname(candidateRootDirPath)
  ) {
    try {
      const rootPackageJson = JSON.parse(
        fs.readFileSync(path.resolve(candidateRootDirPath, 'package.json'), 'utf8')
      ) as PackageJson;
      const relativeDirPath = path.relative(candidateRootDirPath, resolvedDirPath).replaceAll('\\', '/');
      const workspaceDirPaths = getWorkspacePackageJsonPaths({
        dirPath: candidateRootDirPath,
        packageJson: rootPackageJson,
        doesContainSubPackageJsons: false,
      }).map((packageJsonPath) => path.posix.dirname(packageJsonPath));
      if (workspaceDirPaths.includes(relativeDirPath)) return true;
    } catch {
      // No or unparsable manifest at this ancestor: keep walking.
    }
    const isRepoBoundary = fs.existsSync(path.resolve(candidateRootDirPath, '.git'));
    const isFilesystemRoot = candidateRootDirPath === path.dirname(candidateRootDirPath);
    if (isRepoBoundary || isFilesystemRoot) return false;
  }
}

function containsAny(pattern: string, dirPath: string, globIgnore: string[]): boolean {
  return fg.globSync(pattern, { dot: true, cwd: dirPath, ignore: globIgnore }).length > 0;
}

function findCargoTomlDirPaths(dirPath: string, globIgnore: string[]): string[] {
  return fg
    .globSync('**/Cargo.toml', { dot: true, cwd: dirPath, ignore: globIgnore })
    .map((filePath) => path.dirname(filePath))
    .toSorted((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
}

function detectPlaywrightRuntimeImport(dirPath: string, globIgnore: string[]): boolean {
  const files = fg.globSync('{app,src}/**/*.{cjs,cts,js,jsx,mjs,mts,ts,tsx}', {
    dot: true,
    cwd: dirPath,
    ignore: [...globIgnore, '**/__tests__/**', '**/*.spec.*', '**/*.test.*', '**/playwright.config.*'],
  });
  const playwrightImportPattern = buildRuntimeImportRegExp('playwright');
  for (const file of files) {
    const content = fs.readFileSync(path.resolve(dirPath, file), 'utf8');
    if (playwrightImportPattern.test(content)) return true;
  }
  return false;
}

function buildRuntimeImportRegExp(packageName: string): RegExp {
  // Match the bare specifier or any subpath of it (`pkg` / `pkg/sub`), but never a different package
  // that merely shares the prefix (`pkg-other`), since the char after the name must be `/` or a quote.
  const specifier = String.raw`['"]${escapeRegExp(packageName)}(?:/[^'"]*)?['"]`;
  return new RegExp(
    String.raw`\bfrom\s+${specifier}|\bimport\s*\(\s*${specifier}\s*\)|\brequire\s*\(\s*${specifier}\s*\)`,
    'u'
  );
}

async function fetchRepoInfo(dirPath: string, packageJson: PackageJson): Promise<Record<string, unknown> | undefined> {
  const remoteUrl = await getOriginRemoteUrl(dirPath);
  if (remoteUrl) {
    const json = await requestRepoInfo(remoteUrl);
    if (json) return json;
  }

  const url = typeof packageJson.repository === 'string' ? packageJson.repository : packageJson.repository?.url;
  if (url) {
    const json = await requestRepoInfo(url);
    if (json && json.message !== 'Not Found') return json;
  }
}

async function requestRepoInfo(urlOrFullName: string): Promise<Record<string, unknown> | undefined> {
  const [org, name] = gitHubUtil.getOrgAndName(urlOrFullName);
  if (!org || !name) return;

  try {
    // Metadata permission.
    return await requestRepo(org, name);
  } catch (error) {
    const redirectedFullName = getRedirectedRepoFullName(error);
    if (redirectedFullName) {
      // Re-fetch under the redirected identity so a renamed repository still gets complete
      // metadata (visibility included) instead of a bare full_name that would leave
      // isRepoVisibilityKnown false on every subsequent run with the stale remote URL.
      const [redirectedOrg, redirectedName] = redirectedFullName.split('/');
      if (redirectedOrg && redirectedName) {
        try {
          return await requestRepo(redirectedOrg, redirectedName);
        } catch {
          // Fall back to the bare identity below: the repository is still canonicalized, only
          // its visibility stays unknown.
        }
      }
      return { full_name: redirectedFullName };
    }
  }
}

async function requestRepo(owner: string, repo: string): Promise<Record<string, unknown>> {
  try {
    const response = await getOctokit().request('GET /repos/{owner}/{repo}', { owner, repo });
    return response.data;
  } catch (error) {
    // A stale or under-scoped token is refused even for a public repository, which anyone can read.
    if (!hasGitHubToken() || !isGitHubPermissionOrVisibilityError(error)) throw error;
    const response = await getAnonymousOctokit().request('GET /repos/{owner}/{repo}', { owner, repo });
    return response.data;
  }
}

function getRedirectedRepoFullName(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return;

  const response =
    'response' in error
      ? (error as { response?: { status?: number; headers?: Record<string, string | undefined> } }).response
      : undefined;
  const status = response?.status ?? (error as { status?: number }).status;
  if (status !== 301 && status !== 302) return;

  const location = response?.headers?.location;
  if (typeof location !== 'string') return;

  const [org, name] = gitHubUtil.getOrgAndName(location);
  if (!org || !name) return;

  return `${org}/${name}`;
}

/**
 * Resolves `<org>/<name>` from the git remote (falling back to package.json's `repository`) without
 * calling the GitHub API. It works for every workspace package, not just the root — only the root
 * fetches repo info — and it keeps working offline or rate-limited, where an undefined identity
 * would silently reclassify the repository (e.g. making wbfy write willbooster-configs' Renovate
 * preset into the preset itself again).
 */
async function resolveLocalRepoIdentity(
  dirPath: string,
  packageJson: PackageJson
): Promise<[string | undefined, string | undefined]> {
  const remoteUrl = await getOriginRemoteUrl(dirPath);
  if (remoteUrl) {
    const identity = readGitHubIdentity(remoteUrl);
    if (identity) return identity;
  }
  const url = typeof packageJson.repository === 'string' ? packageJson.repository : packageJson.repository?.url;
  if (url) {
    const identity = readGitHubIdentity(url);
    if (identity) return identity;
  }
  return [undefined, undefined];
}

async function getOriginRemoteUrl(dirPath: string): Promise<string | undefined> {
  return (await spawnAndReturnStdout('git', ['config', '--get', 'remote.origin.url'], dirPath)) || undefined;
}

/**
 * `gitHubUtil.getOrgAndName` is host-agnostic, so it happily turns a GitLab URL into an `<org>/<repo>` pair.
 * Everything downstream treats the resulting identity as GitHub (the `github:` repository field is rewritten
 * into package.json), so the host must be verified first; a non-GitHub remote yields no identity, as before.
 */
function readGitHubIdentity(url: string): [string, string] | undefined {
  if (!targetsGitHub(url)) return undefined;
  const [org, name] = gitHubUtil.getOrgAndName(url);
  return org && name ? [canonicalizeOwner(org), name] : undefined;
}

/**
 * Whether the URL's HOST is github.com. Parsed rather than substring-matched: a path such as
 * `https://gitlab.com/github.com/owner/repo.git` would otherwise be taken for GitHub, and an uppercase
 * `GITHUB.COM` would be rejected. `github:owner/repo` is npm's shorthand and names no host, so it is
 * recognized separately; normalizeRepositoryUrlForPackageJson accepts the same shorthand.
 */
function targetsGitHub(url: string): boolean {
  if (/^github:/iu.test(url)) return true;
  // scp-style remotes (`git@github.com:owner/repo.git`) are not valid URLs.
  const scpHost = /^[^/@]*@([^:/]+):/u.exec(url)?.[1];
  if (scpHost) return scpHost.toLowerCase() === 'github.com';
  try {
    return new URL(url.replace(/^git\+/u, '')).hostname.toLowerCase() === 'github.com';
  } catch {
    return false;
  }
}

/**
 * GitHub owner names are case-insensitive, and a remote or manifest URL may spell them any way, but the API's
 * `full_name` always returned the canonical spelling — which the policy checks comparing the exact owner (the
 * ruleset's admins team lookup, the release conventions, the rewritten reusable-workflow owner, the WillBoosterLab
 * pre-push guard) depend on. Canonicalize here so
 * the local fallback yields the same identity the API did, instead of silently skipping those policies.
 */
function canonicalizeOwner(owner: string): string {
  return findWillBoosterOrganization(owner) ?? owner;
}
