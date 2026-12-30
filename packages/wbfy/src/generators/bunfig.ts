import fs from 'node:fs';
import path from 'node:path';

import { parse as parseToml, parseDocument } from '@willbooster/toml';

import releaseAgeGate from '../../configs/releaseAgeGate.json' with { type: 'json' };
import { logger } from '../logger.js';
import type { PackageConfig } from '../packageConfig.js';
import { runWithConcurrencyLimit } from '../utils/concurrencyLimit.js';
import { fsUtil } from '../utils/fsUtil.js';
import { inHouseScopedDependencies, isInHousePackage } from '../utils/inHousePackages.js';
import { doesContainJava } from '../utils/packageCapabilities.js';
import type { WorkspaceRootLike } from '../utils/workspaceUtil.js';

interface BunfigToml {
  install?: {
    exact?: boolean;
    globalStore?: boolean;
    linker?: string;
    minimumReleaseAge?: number;
    minimumReleaseAgeExcludes?: string[];
  };
}

// Keep the UTC cutoff in sync with configs/applyReleaseAgeGate.sh so repository and global
// installs use the same exceptions on the day a release ages out.
export const bunMinimumReleaseAgeSeconds = releaseAgeGate.days * 24 * 60 * 60;
const today = new Date().toISOString().slice(0, 10);
export const bunMinimumReleaseAgeExcludes = [
  ...releaseAgeGate.excludes,
  ...Object.entries<string>(releaseAgeGate.temporaryExcludes)
    .filter(([, gatedAgainFrom]) => today < gatedAgainFrom)
    .map(([packageName]) => packageName),
];

export async function hasCurrentBunReleaseAgeExcludes(config: WorkspaceRootLike): Promise<boolean> {
  const excludes = readBunReleaseAgeExcludes(config.dirPath);
  if (!excludes) return false;
  const expected = await repositoryExcludes(config);
  return excludes.join('\n') === expected.join('\n');
}

export function readBunReleaseAgeExcludes(dirPath: string): string[] | undefined {
  const filePath = path.resolve(dirPath, 'bunfig.toml');
  if (!fs.existsSync(filePath)) return undefined;
  return parseBunfigToml(fs.readFileSync(filePath, 'utf8'))?.install?.minimumReleaseAgeExcludes;
}

/**
 * Rewrites only the release-age excludes of an existing bunfig.toml, leaving every other setting
 * as it is: the files that depend on those settings are not regenerated in the same run.
 * `inHousePackageNames` are added to the excludes that a wbfy run would generate.
 */
export async function updateBunReleaseAgeExcludes(
  config: WorkspaceRootLike,
  inHousePackageNames: string[] = []
): Promise<void> {
  const filePath = path.resolve(config.dirPath, 'bunfig.toml');
  // Without a bunfig.toml the repository has no gate of its own to lift.
  if (!fs.existsSync(filePath)) return;
  const excludes = await repositoryExcludes(config, inHousePackageNames);
  // Read after the registry lookups, so an edit made during them is kept.
  const content = fs.readFileSync(filePath, 'utf8');
  const install = parseBunfigToml(content)?.install;
  // Neither key (the global policy alone applies), or already the expected list. A list without a
  // local gate still counts: Bun applies it to the global one.
  if (
    (install?.minimumReleaseAge === undefined && install?.minimumReleaseAgeExcludes === undefined) ||
    install.minimumReleaseAgeExcludes?.join('\n') === excludes.join('\n')
  ) {
    return;
  }
  const document = parseDocument(content);
  document.setIn(['install', 'minimumReleaseAgeExcludes'], excludes);
  const newContent = document.toString();
  // Written in place, not renamed over: a replacement file would drop the original's mode, ACL,
  // and links. This run changes nothing else, so an interrupted write must not cost the repository
  // its working bunfig.toml either.
  try {
    fs.writeFileSync(filePath, newContent);
  } catch (error) {
    fs.writeFileSync(filePath, content);
    throw error;
  }
  // The refresh command's stdout carries only its JSON result.
  console.error(`Updated the release-age excludes in ${filePath}`);
}

export function readBunGlobalStore(rootDirPath: string): boolean | undefined {
  const filePath = path.resolve(rootDirPath, 'bunfig.toml');
  if (!fs.existsSync(filePath)) return undefined;
  return parseBunfigToml(fs.readFileSync(filePath, 'utf8'))?.install?.globalStore;
}

export function resolveBunGlobalStore(
  configs: PackageConfig[],
  previousGlobalStore: boolean | undefined,
  skipDeps: boolean
): boolean {
  const defaultUseGlobalStore = shouldUseBunGlobalStore(configs);
  return skipDeps ? (previousGlobalStore ?? defaultUseGlobalStore) : defaultUseGlobalStore;
}

export function shouldUseBunGlobalStore(configs: PackageConfig[]): boolean {
  // Blitz builds on Next.js but need not declare it directly, and its codegen also patches Next
  // inside node_modules. Both frameworks therefore require project-local isolated installs.
  // Slidev loads optional Vue compiler peers through local-pkg. The global store realpaths
  // local-pkg outside the project, so Node cannot resolve a compiler declared by the project.
  return !configs.some((config) => config.depending.next || config.depending.blitz || config.depending.slidev);
}

export async function generateBunfigToml(
  config: PackageConfig,
  useGlobalStore: boolean,
  allConfigs: PackageConfig[] = [config]
): Promise<void> {
  return logger.functionIgnoringException('generateBunfigToml', async () => {
    const filePath = path.resolve(config.dirPath, 'bunfig.toml');
    const existingContent = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : undefined;
    const usesPrettierConfig = allConfigs.some(
      (packageConfig) =>
        doesContainJava(packageConfig) ||
        fs.existsSync(path.join(packageConfig.dirPath, '.prettierrc.json')) ||
        Boolean(packageConfig.packageJson?.prettier)
    );
    // In a `bun fmt` run without `--no-config`, a Prettier config makes Bun route TOML through
    // Prettier, which has no TOML parser, even with the oxfmt flavor selected. Java repositories
    // receive that config on this same run.
    const managedIgnorePatterns = usesPrettierConfig ? [...fmtIgnorePatterns, '**/*.toml'] : fmtIgnorePatterns;
    const existingIgnoreLines = extractProjectFmtIgnoreLines(existingContent);
    const projectIgnoreLines = (
      existingIgnoreLines.length > 0
        ? existingIgnoreLines
        : migrateOxfmtIgnoreLines(config.dirPath, managedIgnorePatterns)
    ).filter((line) => !managedIgnorePatterns.some((pattern) => line === `"${pattern}",`));
    const excludes = await repositoryExcludes(config);
    const content = newContent(existingContent, useGlobalStore, managedIgnorePatterns, projectIgnoreLines, excludes);
    await runWithConcurrencyLimit(() => fsUtil.generateFile(filePath, content));
  });
}

async function repositoryExcludes(config: WorkspaceRootLike, inHousePackageNames: string[] = []): Promise<string[]> {
  // Bun 1.5.0 needs exact names even when npm and Yarn accept the scope glob.
  const excludes = new Set([
    ...bunMinimumReleaseAgeExcludes,
    ...inHouseScopedDependencies(config),
    ...inHousePackageNames,
  ]);
  // An in-house package can be listed before any manifest or lockfile names it, so what an earlier run added stays.
  for (const name of readBunReleaseAgeExcludes(config.dirPath) ?? []) {
    const isPlainName = !name.includes('*') && !name.includes('@', 1);
    if (!isPlainName || excludes.has(name) || Object.hasOwn(releaseAgeGate.temporaryExcludes, name)) continue;
    if (await isInHousePackage(name)) excludes.add(name);
  }
  return [...excludes].toSorted();
}

const fmtIgnorePatterns = [
  // Only the root one is generated. The skip in index.ts compares it with the generator's exact output.
  '/AGENTS.md',
  '**/.agents/**',
  '**/.claude/**',
  '**/.devcontainer/**',
  '**/.idea/AugmentWebviewStateStore.xml',
  '**/.idea/copilot*/**',
  '**/.playwright-cli/**',
  '**/.serena/**',
  '**/.tmp/**',
  '**/.venv/**',
  '**/.yarn/**',
  '**/3rd-party/**',
  '**/@types/**',
  '**/@willbooster/**',
  '**/__generated__/**',
  '**/android/**',
  '**/bin/**',
  '**/build/**',
  '**/coverage/**',
  '**/dist/**',
  '**/ios/**',
  '**/no-format/**',
  '**/node_modules/**',
  '**/temp/**',
  '**/tmp/**',
  '**/test-fixtures/**',
  '**/test-results/**',
  '**/test/fixtures/**',
  '**/.aider*',
  '**/.env.production',
  '**/.pnp.js',
  '**/*/mount/*.hash',
  '**/*.d.ts',
  // Prettier formats Java; a `bun fmt` run without `--no-config` would run it a second time through
  // a Prettier config's plugin.
  '**/*.java',
  '**/*.min.*js',
  // Tree-sitter owns these JSON files' layout, including their missing final newline.
  // Formatting them makes a subsequent `tree-sitter generate` dirty the working tree.
  '**/src/grammar.json',
  '**/src/node-types.json',
];

// Lines below this comment in `ignorePatterns` belong to the repository and survive regeneration.
const projectIgnorePatternsComment = '# Project-specific patterns';

const newContent = (
  existingContent: string | undefined,
  useGlobalStore: boolean,
  managedIgnorePatterns: string[],
  projectIgnoreLines: string[],
  excludes: string[]
): string => {
  const bunfigToml = parseBunfigToml(existingContent);
  // Turbopack rejects global-store symlinks because they resolve outside its filesystem root.
  // Keeping Next.js installs project-local avoids widening that root to $HOME (or `/` in Docker),
  // which would expand development filesystem watching and bypass the boundary's cache benefits.
  const globalStoreLine = useGlobalStore ? 'globalStore = true' : 'globalStore = false';
  // No `[run] bun = true`: its node->bun PATH shim leaks into every child process and breaks
  // tools requiring real Node.js (Playwright, wrangler, vinext); any existing setting is dropped.
  // publicHoistPattern — tsx: build-ts under Node.js spawns `node --import tsx`, which resolves
  // tsx from the consumer package's directory, not from build-ts's own dependencies.
  // fmt overrides: sorting imports would move a repository's own imports into the managed blocks
  // of oxlint.config.ts, which wbfy replaces wholesale.
  // fmt flavor: oxfmt's output, which repositories already follow, differs from Prettier's in places
  // (e.g. long union types).
  return `env = false
telemetry = false

${extractRawTestSections(existingContent)}[install]
exact = ${bunfigToml?.install?.exact === false ? 'false' : 'true'}
${globalStoreLine}
linker = "isolated"
publicHoistPattern = ["tsx"]
minimumReleaseAge = ${bunMinimumReleaseAgeSeconds}
minimumReleaseAgeExcludes = [
${excludes.map((packageName) => `  ${JSON.stringify(packageName)},`).join('\n')}
]

[fmt]
flavor = "oxfmt"
printWidth = 120
singleQuote = true
sortImports = true
sortPackageJson = true
trailingComma = "es5"
ignorePatterns = [
${managedIgnorePatterns.map((pattern) => `  "${pattern}",`).join('\n')}
${projectIgnoreLines.length > 0 ? `  ${projectIgnorePatternsComment}\n${projectIgnoreLines.map((line) => `  ${line}`).join('\n')}\n` : ''}]

[[fmt.overrides]]
files = ["**/oxlint.config.ts"]
options = { sortImports = false }
`;
};

/**
 * Preserve the project's `[test]` sections (e.g. preload scripts swapping a Cloudflare D1 client
 * for a local SQLite one) verbatim, comments included; wbfy manages only the other sections.
 */
export function extractRawTestSections(content: string | undefined): string {
  if (!content) return '';

  const preservedLines: string[] = [];
  let inTestSection = false;
  for (const line of content.split('\n')) {
    const sectionMatch = /^\s*\[([^\]]+)\]/.exec(line);
    if (sectionMatch) {
      inTestSection = sectionMatch[1] === 'test' || (sectionMatch[1] as string).startsWith('test.');
    }
    if (inTestSection && line.trim()) {
      preservedLines.push(line);
    }
  }
  return preservedLines.length > 0 ? `${preservedLines.join('\n')}\n\n` : '';
}

function extractProjectFmtIgnoreLines(content: string | undefined): string[] {
  const lines = content?.split('\n') ?? [];
  const arrayStartIndex = lines.findIndex((line) => /^\s*ignorePatterns\s*=\s*\[\s*$/.test(line));
  const arrayEndIndex = lines.findIndex((line, index) => index > arrayStartIndex && line.trim() === ']');
  if (arrayStartIndex === -1 || arrayEndIndex === -1) return [];
  const arrayLines = lines.slice(arrayStartIndex + 1, arrayEndIndex);
  // A marker anywhere else is dropped, since lines after it would be pulled into the array.
  const markerIndex = arrayLines.findIndex((line) => line.trim() === projectIgnorePatternsComment);
  if (markerIndex === -1) return [];
  return arrayLines
    .slice(markerIndex + 1)
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * Convert the repository's own `ignorePatterns` in oxfmt.config.ts, which removeOxfmtConfig deletes
 * later in the same run, into bunfig.toml lines, keeping the comments that explain them.
 */
function migrateOxfmtIgnoreLines(dirPath: string, managedIgnorePatterns: string[]): string[] {
  const migratedLines: string[] = [];
  let pendingComments: string[] = [];
  let inIgnorePatterns = false;
  for (const line of readOxfmtProjectSection(dirPath).split('\n')) {
    const { code, comment, patterns } = parseOxfmtConfigLine(line);
    if (comment !== undefined) pendingComments.push(`# ${comment}`.trimEnd());
    if (!code.trim()) continue;

    inIgnorePatterns ||= /\bignorePatterns\s*=/.test(code);
    const projectPatterns = patterns.filter((pattern) => !managedIgnorePatterns.includes(pattern));
    if (inIgnorePatterns && projectPatterns.length > 0) {
      migratedLines.push(...pendingComments, ...projectPatterns.map((pattern) => `${JSON.stringify(pattern)},`));
    }
    // Comments above the assignment or its spread line describe the patterns that follow.
    if (!inIgnorePatterns || patterns.length > 0) pendingComments = [];
    // `...(oxfmtResolvedConfig.ignorePatterns ?? [])` contains a bracket, so only a closing one ends.
    if (/\]\s*;?\s*$/.test(code)) inIgnorePatterns = false;
  }
  return migratedLines;
}

function parseOxfmtConfigLine(line: string): { code: string; comment?: string; patterns: string[] } {
  // One left-to-right scan: a quoted pattern consumes its own `//`, and a comment runs to the end of the line.
  const tokens = [...line.matchAll(/'([^']*)'|"([^"]*)"|\/\/\s?(.*)$/g)];
  const commentToken = tokens.find((token) => token[3] !== undefined);
  return {
    code: commentToken ? line.slice(0, commentToken.index) : line,
    comment: commentToken?.[3],
    patterns: tokens.flatMap((token) => (token[3] === undefined ? [token[1] ?? token[2] ?? ''] : [])),
  };
}

function readOxfmtProjectSection(dirPath: string): string {
  const filePath = path.resolve(dirPath, 'oxfmt.config.ts');
  if (!fs.existsSync(filePath)) return '';
  const content = fs.readFileSync(filePath, 'utf8');
  return /wbfy:end oxfmt-base([\s\S]*?)\/\/ wbfy:start oxfmt-export/.exec(content)?.[1] ?? '';
}

function parseBunfigToml(content: string | undefined): BunfigToml | undefined {
  if (!content) {
    return undefined;
  }
  try {
    return parseToml(content) as BunfigToml;
  } catch {
    return undefined;
  }
}
