import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import merge from 'deepmerge';

import { logger } from '../logger.js';
import type { PackageConfig } from '../packageConfig.js';
import { fsUtil } from '../utils/fsUtil.js';
import { jsoncUtil } from '../utils/jsoncUtil.js';
import { overwriteMerge } from '../utils/mergeUtil.js';

const sharedPreset = 'github>WillBooster/willbooster-configs:renovate.jsonc';
// The preset without the private-registry hostRules of `sharedPreset`, which repositories outside the
// WillBooster organizations cannot resolve.
const baseSharedPreset = 'github>WillBooster/willbooster-configs:renovate-base.jsonc';
const sharedPresets = new Set([sharedPreset, baseSharedPreset]);
const generatedSettings = {
  $schema: 'https://docs.renovatebot.com/renovate-schema.json',
  extends: [sharedPreset],
};

interface PackageRule {
  matchPackageNames?: string[];
  matchFileNames?: string[];
  allowedVersions?: string;
  description?: string;
}

type Settings = Partial<typeof generatedSettings> & {
  description?: string;
  forkProcessing?: string;
  packageRules?: PackageRule[];
};

const defaultManagedFileName = 'renovate.jsonc';
const forkManagedFileName = 'renovate.json';
const forkDescription =
  'Where the Renovate app is installed for all repositories, it skips a fork unless a file with exactly this name (not renovate.jsonc) enables forkProcessing';
const blitzNextRuleDescription = 'Keep Blitz apps on Next.js 15';
const managedRuleDescriptions = new Set([blitzNextRuleDescription]);

// wbfy supports one canonical Renovate location per repository. Non-canonical configs are fixed in the target
// repository instead of being parsed, merged, or deleted here.
const nonCanonicalConfigPaths = [
  forkManagedFileName,
  'renovate.json5',
  '.github/renovate.json',
  '.github/renovate.jsonc',
  '.github/renovate.json5',
  '.renovaterc',
  '.renovaterc.json',
  '.renovaterc.json5',
];

export async function generateRenovateJsonc(
  config: PackageConfig,
  allPackageConfigs: PackageConfig[] = [config]
): Promise<void> {
  return logger.functionIgnoringException('generateRenovateJsonc', async () => {
    const { filePath, oldFilePath } = resolveManagedFilePaths(config);
    const unsupportedLocation = await findUnsupportedLocation(config, filePath, oldFilePath);
    if (unsupportedLocation) {
      console.warn(`Skipped generating ${filePath} because ${unsupportedLocation}.`);
      return;
    }

    const oldContent = await fsUtil.readFileIfExists(oldFilePath);
    let oldSettings: Settings | undefined;
    if (oldContent !== undefined && !jsoncUtil.isTriviaOnly(oldContent)) {
      oldSettings = jsoncUtil.parseObjectIgnoringError<Settings>(oldContent);
      if (!oldSettings) {
        console.warn(`Skipped generating ${filePath} because the content of ${oldFilePath} is not parsable as JSONC.`);
        return;
      }
    }

    if (oldSettings?.extends !== undefined && !Array.isArray(oldSettings.extends)) {
      console.warn(`Skipped generating ${filePath} because "extends" is not an array.`);
      return;
    }

    const newSettings = buildSettings(config, allPackageConfigs, oldSettings);
    await (config.isFork
      ? writeForkFile(filePath, oldFilePath, oldContent, newSettings)
      : updateManagedFile(filePath, oldContent, newSettings));
  });
}

/** `oldFilePath` differs from `filePath` only when a fork still has the config that Renovate ignores there. */
function resolveManagedFilePaths(config: PackageConfig): { filePath: string; oldFilePath: string } {
  const defaultFilePath = path.resolve(config.dirPath, defaultManagedFileName);
  if (!config.isFork) return { filePath: defaultFilePath, oldFilePath: defaultFilePath };

  const filePath = path.resolve(config.dirPath, forkManagedFileName);
  const movesDefaultFile = fs.existsSync(defaultFilePath) && !fs.lstatSync(filePath, { throwIfNoEntry: false });
  return { filePath, oldFilePath: movesDefaultFile ? defaultFilePath : filePath };
}

async function findUnsupportedLocation(
  config: PackageConfig,
  filePath: string,
  oldFilePath: string
): Promise<string | undefined> {
  const oldFileStats = await fs.promises.lstat(oldFilePath).catch(() => {});
  if (oldFileStats?.isSymbolicLink()) return `${oldFilePath} is a symbolic link`;

  for (const relativePath of [defaultManagedFileName, ...nonCanonicalConfigPaths]) {
    const candidate = path.resolve(config.dirPath, relativePath);
    if (candidate === filePath || candidate === oldFilePath) continue;
    if (await fs.promises.lstat(candidate).catch(() => {})) {
      return `the repository has a non-canonical Renovate config at ${candidate}`;
    }
  }
  if (config.packageJson?.renovate) return 'the repository has a non-canonical Renovate config in package.json';
}

async function updateManagedFile(
  filePath: string,
  oldContent: string | undefined,
  newSettings: Settings
): Promise<void> {
  const { content, keysLosingComments } = jsoncUtil.stringifyPreservingTrivia(
    oldContent,
    newSettings as Record<string, unknown>
  );
  if (oldContent !== undefined && normalize(content) === normalize(oldContent)) return;
  if (!(await fsUtil.generateFile(filePath, content))) return;

  for (const key of keysLosingComments) {
    console.warn(`Comments inside "${key}" were dropped while rewriting it in ${filePath}.`);
  }
}

/** Writes strict JSON, which `renovate.json` must be, and leaves a file that already is and has the settings as it is. */
async function writeForkFile(
  filePath: string,
  oldFilePath: string,
  oldContent: string | undefined,
  newSettings: Settings
): Promise<void> {
  const content = JSON.stringify(newSettings, undefined, 2);
  if (oldFilePath === filePath && isDeepStrictEqual(parseStrictJson(oldContent), JSON.parse(content))) return;
  // Renaming before writing keeps one file at any time: a run that finds both refuses to choose, so an interrupted one could never be completed.
  if (oldFilePath !== filePath) await fs.promises.rename(oldFilePath, filePath);
  if (!(await fsUtil.generateFile(filePath, content))) return;

  if (oldContent !== undefined && jsoncUtil.containsComment(oldContent)) {
    console.warn(`Comments of ${oldFilePath} were dropped while writing ${filePath}.`);
  }
}

function parseStrictJson(content: string | undefined): unknown {
  try {
    return JSON.parse(content ?? '');
  } catch {
    return undefined;
  }
}

function buildSettings(
  config: PackageConfig,
  allPackageConfigs: PackageConfig[],
  oldSettings: Settings | undefined
): Settings {
  const settings: Settings = oldSettings
    ? (merge.all([generatedSettings, oldSettings, generatedSettings], {
        arrayMerge: overwriteMerge,
      }) as Settings)
    : structuredClone(generatedSettings);
  if (config.isFork) {
    settings.description ??= forkDescription;
    settings.forkProcessing ??= 'enabled';
  }
  const existingExtends = oldSettings?.extends ?? [];
  settings.extends = config.isWillBoosterConfigs
    ? existingExtends.filter((preset) => preset !== sharedPreset)
    : existingExtends.some((preset) => sharedPresets.has(preset))
      ? existingExtends
      : [config.repository && !config.isWillBoosterRepo ? baseSharedPreset : sharedPreset, ...existingExtends];
  const managedRules: PackageRule[] = [];
  const blitzManifestPaths = allPackageConfigs
    .filter((packageConfig) => packageConfig.depending.blitz)
    .map((packageConfig) => path.relative(config.dirPath, path.join(packageConfig.dirPath, 'package.json')));
  if (blitzManifestPaths.length > 0) {
    managedRules.push({
      description: blitzNextRuleDescription,
      matchPackageNames: ['next'],
      matchFileNames: blitzManifestPaths,
      allowedVersions: '15.x',
    });
  }
  const packageRules = replaceDuplicatePackageRules(settings.packageRules ?? [], managedRules);
  // jsoncUtil.stringifyPreservingTrivia deletes a property only when its key is set to `undefined`.
  settings.packageRules = packageRules.length > 0 ? packageRules : undefined;
  return settings;
}

/**
 * Replaces with the managed rules each existing rule that duplicates one: wbfy's earlier output (by description) and any
 * rule selecting exactly a managed rule's package names and file names with no other selector. Other rules are kept in
 * order, and the managed rules come last because Renovate lets a later matching rule override an earlier one.
 */
function replaceDuplicatePackageRules(existingRules: PackageRule[], managedRules: PackageRule[]): PackageRule[] {
  const keptRules = existingRules.filter(
    (rule) => !isManagedRule(rule) && !managedRules.some((managedRule) => duplicates(rule, managedRule))
  );
  return [...keptRules, ...managedRules];
}

function duplicates(rule: PackageRule, managedRule: PackageRule): boolean {
  const hasOtherSelector = Object.keys(rule).some(
    (key) => isSelector(key) && key !== 'matchPackageNames' && key !== 'matchFileNames'
  );
  return (
    !hasOtherSelector &&
    haveSameElements(rule.matchPackageNames ?? [], managedRule.matchPackageNames ?? []) &&
    haveSameElements(rule.matchFileNames ?? [], managedRule.matchFileNames ?? [])
  );
}

function isSelector(key: string): boolean {
  return /^(match|exclude)[A-Z]/u.test(key);
}

function isManagedRule(rule: PackageRule): boolean {
  return rule.description !== undefined && managedRuleDescriptions.has(rule.description);
}

function haveSameElements(left: string[], right: string[]): boolean {
  const leftSet = new Set(left);
  return leftSet.size === new Set(right).size && right.every((element) => leftSet.has(element));
}

function normalize(content: string): string {
  const trimmedContent = content.trim();
  return trimmedContent ? trimmedContent + '\n' : '';
}
