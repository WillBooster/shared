import { afterEach, expect, mock, spyOn, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { updateReleaseAgeExcludes } from '../../src/commands/updateReleaseAgeExcludes.js';
import {
  bunMinimumReleaseAgeSeconds,
  extractRawTestSections,
  generateBunfigToml,
  hasCurrentBunReleaseAgeExcludes,
  readBunGlobalStore,
  resolveBunGlobalStore,
  shouldUseBunGlobalStore,
  updateBunReleaseAgeExcludes,
} from '../../src/generators/bunfig.js';
import { createConfig } from '../helpers/testConfig.js';

afterEach(() => {
  mock.restore();
});

test('preserves [test] sections with their comments and drops other sections', () => {
  const existingContent = `env = false
telemetry = false

[run]
bun = true

[test]
# The production db client targets Cloudflare D1; unit tests swap it for a
# local SQLite client before any test module loads.
preload = ["./test/unit/preloadDbClient.ts"]

[install]
exact = true
`;

  expect(extractRawTestSections(existingContent)).toBe(`[test]
# The production db client targets Cloudflare D1; unit tests swap it for a
# local SQLite client before any test module loads.
preload = ["./test/unit/preloadDbClient.ts"]

`);
});

test('returns an empty string when there is no [test] section', () => {
  expect(extractRawTestSections(undefined)).toBe('');
  expect(extractRawTestSections('env = false\n\n[install]\nexact = true\n')).toBe('');
});

test('keeps Next.js and Blitz dependencies inside the project', () => {
  expect(shouldUseBunGlobalStore([createConfig()])).toBe(true);
  expect(
    shouldUseBunGlobalStore([createConfig(), createConfig({ depending: { ...createConfig().depending, next: true } })])
  ).toBe(false);
  expect(
    shouldUseBunGlobalStore([createConfig(), createConfig({ depending: { ...createConfig().depending, blitz: true } })])
  ).toBe(false);
});

test('keeps the existing install layout when dependency updates are skipped', () => {
  const nextConfig = createConfig({ depending: { ...createConfig().depending, next: true } });
  expect(resolveBunGlobalStore([nextConfig], true, true)).toBe(true);
  expect(resolveBunGlobalStore([createConfig()], false, true)).toBe(false);
  expect(resolveBunGlobalStore([nextConfig], undefined, true)).toBe(false);
});

test('keeps Next.js dependencies inside the Turbopack filesystem root', async () => {
  const tempDirPath = await fs.promises.realpath(fs.mkdtempSync(path.join(os.tmpdir(), 'wbfy-next-bunfig-')));
  try {
    // The root package need not depend on Next.js when a workspace app does; the repository-wide
    // decision is passed separately from the root PackageConfig.
    const config = createConfig({ dirPath: tempDirPath });
    await generateBunfigToml(config, false);

    const content = fs.readFileSync(path.join(tempDirPath, 'bunfig.toml'), 'utf8');
    expect(content).toContain('globalStore = false');
    expect(content).toContain('linker = "isolated"');
    expect(readBunGlobalStore(tempDirPath)).toBe(false);
  } finally {
    fs.rmSync(tempDirPath, { force: true, recursive: true });
  }
});

test('overwrites any existing minimumReleaseAge with the org default — the gate is org policy', async () => {
  const tempDirPath = await fs.promises.realpath(fs.mkdtempSync(path.join(os.tmpdir(), 'wbfy-bunfig-')));
  try {
    // A weakened (or stale) repository-side value must not survive regeneration; otherwise editing
    // bunfig.toml would effectively disable the supply-chain gate.
    fs.writeFileSync(path.join(tempDirPath, 'bunfig.toml'), '[install]\nminimumReleaseAge = 172800\n');
    await generateBunfigToml(createConfig({ dirPath: tempDirPath }), true);

    const content = fs.readFileSync(path.join(tempDirPath, 'bunfig.toml'), 'utf8');
    expect(content).toContain(`minimumReleaseAge = ${bunMinimumReleaseAgeSeconds}\n`);
    expect(content).not.toContain('172800');
  } finally {
    fs.rmSync(tempDirPath, { force: true, recursive: true });
  }
});

test('keeps only policy exemptions and in-house names', async () => {
  mockRegistry({ 'in-house-tool': ['exkazuu'], 'my-repo-specific-package': ['exkazuu', 'someone'] });
  const tempDirPath = await fs.promises.realpath(fs.mkdtempSync(path.join(os.tmpdir(), 'wbfig-excludes-')));
  try {
    const packageJson = { workspaces: ['apps/*'] };
    const config = createConfig({ dirPath: tempDirPath, packageJson });
    const app = path.join(tempDirPath, 'apps', 'app');
    fs.mkdirSync(app, { recursive: true });
    fs.writeFileSync(path.join(tempDirPath, 'package.json'), JSON.stringify(packageJson));
    fs.writeFileSync(
      path.join(app, 'package.json'),
      JSON.stringify({
        dependencies: {
          '@willbooster-private/new-package': '1.0.0',
          '@willbooster-private-other/new-package': '1.0.0',
        },
        optionalDependencies: {
          alias: 'npm:@willbooster-private/optional@1.0.0',
          '@willbooster-private/public-alias': 'npm:public-target@1.0.0',
        },
      })
    );
    fs.writeFileSync(
      path.join(tempDirPath, 'bunfig.toml'),
      `[install]
minimumReleaseAge = 604800 # 7 days
minimumReleaseAgeExcludes = [
    "@next/eslint-plugin-next",
    "build-ts",
    # ---------- repository-specific entries ----------
    "my-repo-specific-package",
    "in-house-tool",
    "unreachable-tool",
    "build-ts@1.0.0",
]
`
    );
    fs.writeFileSync(
      path.join(tempDirPath, 'bun.lock'),
      `{ "packages": { "alias": ["@willbooster/transitive@1.0.0", "", {}, ""], "zod": ["zod@4.0.0", "", {}, ""], } }`
    );
    await generateBunfigToml(config, true);
    const content = fs.readFileSync(path.join(tempDirPath, 'bunfig.toml'), 'utf8');
    expect(content).not.toContain('@next/eslint-plugin-next');
    expect(content).not.toContain('my-repo-specific-package');
    expect(content).not.toContain('---------- repository-specific entries');
    expect(content).toContain('"@willbooster-private/new-package"');
    expect(content).toContain('"@willbooster-private/optional"');
    expect(content).not.toContain('public-alias');
    expect(content).not.toContain('public-target');
    expect(content).not.toContain('@willbooster-private-other/');
    expect(content).toContain('"build-ts"');
    expect(content).toContain('"in-house-tool"');
    expect(content).toContain('"@willbooster/transitive"');
    expect(content).not.toContain('unreachable-tool');
    expect(content).not.toContain('build-ts@');
    expect(content).not.toContain('"zod"');
    expect(await hasCurrentBunReleaseAgeExcludes(config)).toBe(true);
    fs.writeFileSync(
      path.join(app, 'package.json'),
      JSON.stringify({ dependencies: { '@willbooster-private/another-package': '1.0.0' } })
    );
    expect(await hasCurrentBunReleaseAgeExcludes(config)).toBe(false);
    await updateBunReleaseAgeExcludes(config);
    expect(fs.readFileSync(path.join(tempDirPath, 'bunfig.toml'), 'utf8')).toContain(
      '"@willbooster-private/another-package"'
    );
  } finally {
    fs.rmSync(tempDirPath, { force: true, recursive: true });
  }
});

test('the refresh command adds only in-house packages, and later runs keep them', async () => {
  const requestedUrls = mockRegistry({ 'refreshed-tool': ['exkazuu'], zod: ['colinhacks'] });
  const write = spyOn(process.stdout, 'write').mockImplementation(() => true);
  const info = spyOn(console, 'info').mockImplementation(() => {});
  const tempDirPath = await fs.promises.realpath(fs.mkdtempSync(path.join(os.tmpdir(), 'wbfy-refresh-')));
  try {
    const filePath = path.join(tempDirPath, 'bunfig.toml');
    fs.writeFileSync(path.join(tempDirPath, 'package.json'), '{}');
    const before = `[install]
minimumReleaseAge = 604800
minimumReleaseAgeExcludes = [
  "build-ts",
]

[fmt]
singleQuote = false # kept
`;
    fs.writeFileSync(filePath, before);
    await updateReleaseAgeExcludes(tempDirPath, [
      '@willbooster/brand-new',
      'refreshed-tool',
      'zod',
      'unreachable-refreshed-tool',
    ]);
    expect(write).toHaveBeenCalledTimes(1);
    expect(info).not.toHaveBeenCalled();
    expect(JSON.parse(write.mock.lastCall?.[0] as string)).toEqual({
      inHouse: ['@willbooster/brand-new', 'refreshed-tool'],
      thirdParty: ['zod', 'unreachable-refreshed-tool'],
    });
    expect(new Set(requestedUrls.map((url) => new URL(url).pathname))).toEqual(
      new Set(['/refreshed-tool', '/zod', '/unreachable-refreshed-tool'])
    );
    const content = fs.readFileSync(filePath, 'utf8');
    expect(content.replace(/(?:  "[^"]+",\n)+/, '  "build-ts",\n')).toBe(before);
    const config = createConfig({ dirPath: tempDirPath, packageJson: {} });
    expect(await hasCurrentBunReleaseAgeExcludes(config)).toBe(true);
    await generateBunfigToml(config, true);
    const excludes = (Bun.TOML.parse(fs.readFileSync(filePath, 'utf8')) as BunfigExcludes).install
      .minimumReleaseAgeExcludes;
    expect(excludes).toEqual(expect.arrayContaining(['@willbooster/brand-new', 'refreshed-tool', '@openai/codex']));
    expect(excludes).not.toContain('zod');
    expect(excludes).not.toContain('unreachable-refreshed-tool');
  } finally {
    fs.rmSync(tempDirPath, { force: true, recursive: true });
  }
});

test('the refresh command fails without a writable gate in the repository', async () => {
  const tempDirPath = await fs.promises.realpath(fs.mkdtempSync(path.join(os.tmpdir(), 'wbfy-refresh-')));
  try {
    fs.writeFileSync(path.join(tempDirPath, 'package.json'), '{}');
    fs.writeFileSync(path.join(tempDirPath, 'bunfig.toml'), '[install]\nexact = true\n');
    await expect(updateReleaseAgeExcludes(tempDirPath, ['@willbooster/brand-new'])).rejects.toThrow(
      'no release-age gate'
    );
    fs.renameSync(path.join(tempDirPath, 'bunfig.toml'), path.join(tempDirPath, 'shared.toml'));
    fs.symlinkSync('shared.toml', path.join(tempDirPath, 'bunfig.toml'));
    await expect(updateReleaseAgeExcludes(tempDirPath, ['@willbooster/brand-new'])).rejects.toThrow('is a symlink');
  } finally {
    fs.rmSync(tempDirPath, { force: true, recursive: true });
  }
});

test('carries the repository-specific formatter ignores from oxfmt.config.ts over regenerations', async () => {
  const tempDirPath = await fs.promises.realpath(fs.mkdtempSync(path.join(os.tmpdir(), 'wbfy-fmt-ignores-')));
  try {
    fs.writeFileSync(
      path.join(tempDirPath, 'oxfmt.config.ts'),
      `// wbfy:start oxfmt-base
const oxfmtResolvedConfig = require('@willbooster/oxfmt-config');
// wbfy:end oxfmt-base

// Keep generator output byte-identical.
oxfmtResolvedConfig.ignorePatterns = [
  ...(oxfmtResolvedConfig.ignorePatterns ?? []),
  'examples/**',
  // Upstream layout.
  'grammar.js', // not 'grammar/**'
  // Already ignored by wbfy.
  '**/src/grammar.json',
];
oxfmtResolvedConfig.ignorePatterns = [...(oxfmtResolvedConfig.ignorePatterns ?? []), 'src/**', '**/dist/**', '**/*.toml'];

// wbfy:start oxfmt-export
module.exports = oxfmtResolvedConfig;
// wbfy:end oxfmt-export
`
    );
    // A Prettier config makes wbfy manage `**/*.toml` too.
    fs.writeFileSync(path.join(tempDirPath, '.prettierrc.json'), '{}');
    const config = createConfig({ dirPath: tempDirPath });
    await generateBunfigToml(config, true);
    // removeOxfmtConfig deletes the file later in the same wbfy run.
    fs.rmSync(path.join(tempDirPath, 'oxfmt.config.ts'));
    await generateBunfigToml(config, true);

    const content = fs.readFileSync(path.join(tempDirPath, 'bunfig.toml'), 'utf8');
    expect(content).toContain(`  # Project-specific patterns
  # Keep generator output byte-identical.
  "examples/**",
  # Upstream layout.
  # not 'grammar/**'
  "grammar.js",
  "src/**",
]
`);
    const ignorePatterns = (Bun.TOML.parse(content) as { fmt: { ignorePatterns: string[] } }).fmt.ignorePatterns;
    expect(ignorePatterns.filter((pattern) => pattern === '**/dist/**')).toHaveLength(1);
    expect(ignorePatterns.filter((pattern) => pattern === '**/*.toml')).toHaveLength(1);
  } finally {
    fs.rmSync(tempDirPath, { force: true, recursive: true });
  }
});

test('drops a project formatter ignore marker placed outside the [fmt] ignorePatterns array', async () => {
  const tempDirPath = await fs.promises.realpath(fs.mkdtempSync(path.join(os.tmpdir(), 'wbfy-fmt-marker-')));
  try {
    fs.writeFileSync(
      path.join(tempDirPath, 'bunfig.toml'),
      `# Project-specific patterns
env = false

[install]
minimumReleaseAgeExcludes = [
  "build-ts",
]

[fmt]
ignorePatterns = [
  "**/dist/**",
] # Project-specific patterns
"src/**",
`
    );
    await generateBunfigToml(createConfig({ dirPath: tempDirPath }), true);

    const content = fs.readFileSync(path.join(tempDirPath, 'bunfig.toml'), 'utf8');
    const bunfigToml = Bun.TOML.parse(content) as { fmt: { ignorePatterns: string[] } };
    expect(bunfigToml.fmt.ignorePatterns).not.toContain('src/**');
    expect(content).not.toContain('# Project-specific patterns');
  } finally {
    fs.rmSync(tempDirPath, { force: true, recursive: true });
  }
});

interface BunfigExcludes {
  install: { minimumReleaseAgeExcludes: string[] };
}

/** Packages other than those of `maintainers` fail their lookup. */
function mockRegistry(maintainers: Record<string, string[]>): string[] {
  const requestedUrls: string[] = [];
  spyOn(console, 'warn').mockImplementation(() => {});
  spyOn(globalThis, 'fetch').mockImplementation((async (url: string) => {
    requestedUrls.push(url);
    const names = maintainers[decodeURIComponent(new URL(url).pathname.slice(1))];
    return names
      ? Response.json({ maintainers: names.map((name) => ({ name })) })
      : new Response('unavailable', { status: 503 });
  }) as unknown as typeof fetch);
  return requestedUrls;
}
