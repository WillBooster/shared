import { expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { $ } from 'bun';
import type { PackageJson } from 'type-fest';

import { generatePackageJson } from '../../src/generators/packageJson.js';
import { getPackageConfig } from '../../src/packageConfig.js';
import { createConfig } from '../helpers/testConfig.js';

setDefaultTimeout(60_000);

interface GeneratedPackageJson {
  dependencies?: Record<string, string | undefined>;
  devDependencies?: Record<string, string | undefined>;
  license?: string;
  name?: string;
  peerDependencies?: Record<string, string | undefined>;
  private?: boolean;
  publishConfig?: { access?: string; registry?: string };
  scripts?: Record<string, string | undefined>;
  trustedDependencies?: string[];
}

const genI18nTsDepending = {
  ...createConfig().depending,
  genI18nTs: true,
};

test('does not restore missing default gen-i18n-ts script with managed wb gen-code postinstall', async () => {
  const packageJson = await generatePackageJsonFrom(
    {
      dependencies: {
        'gen-i18n-ts': '4.0.6',
      },
      scripts: {},
    },
    { depending: genI18nTsDepending, isRoot: true },
    { createI18nDir: true }
  );

  expect(packageJson.scripts).toMatchObject({
    cleanup: 'bun wb lint --fix --format',
    'gen-code': 'bun wb gen-code',
    postinstall: 'bun wb gen-code',
  });
  expect(packageJson.scripts?.['gen-i18n-ts']).toBeUndefined();
});

test('keeps custom gen-i18n-ts scripts while adding wb gen-code', async () => {
  const packageJson = await generatePackageJsonFrom(
    {
      scripts: {
        'gen-i18n-ts': 'gen-i18n-ts -i locales -o src/i18n.ts -d en-US',
      },
      dependencies: {
        'gen-i18n-ts': '4.0.6',
      },
    },
    { depending: genI18nTsDepending, isRoot: true },
    { createI18nDir: true }
  );

  expect(packageJson.scripts).toMatchObject({
    'gen-code': 'bun wb gen-code',
    'gen-i18n-ts': 'gen-i18n-ts -i locales -o src/i18n.ts -d en-US',
  });
});

// The same shapes but mixing in the project's OWN command. The parser cannot preserve it across the unsupported
// shell syntax, so the script is left alone rather than silently losing that command.
test('leaves an unparseable postinstall carrying a project command alone', async () => {
  const postinstall = 'patch-package > /dev/null && bun run gen-i18n-ts';
  const packageJson = await generatePackageJsonFrom(
    { scripts: { postinstall }, dependencies: { 'gen-i18n-ts': '4.0.6' } },
    { depending: genI18nTsDepending },
    { createI18nDir: true }
  );

  expect(packageJson.scripts?.postinstall).toBe(postinstall);
});

test('keeps build-ts as a runtime dependency when prisma seed uses it', async () => {
  const oldBuildTsVersion = '0.0.1';
  const packageJson = await generatePackageJsonFrom({
    devDependencies: {
      'build-ts': oldBuildTsVersion,
    },
    dependencies: {
      'build-ts': oldBuildTsVersion,
    },
    prisma: {
      seed: 'build-ts run prisma/seed.ts',
    },
    scripts: {},
  });

  expect(packageJson.dependencies?.['build-ts']).toMatch(/^\d+\.\d+\.\d+/u);
  expect(packageJson.dependencies?.['build-ts']).not.toBe(oldBuildTsVersion);
  expect(packageJson.devDependencies?.['build-ts']).toBeUndefined();
});

test('keeps build-ts as a runtime dependency when seed script uses it', async () => {
  const oldBuildTsVersion = '0.0.1';
  const packageJson = await generatePackageJsonFrom({
    devDependencies: {
      'build-ts': oldBuildTsVersion,
    },
    scripts: {
      seed: 'build-ts run db/seed.ts',
    },
  });

  expect(packageJson.dependencies?.['build-ts']).toMatch(/^\d+\.\d+\.\d+/u);
  expect(packageJson.dependencies?.['build-ts']).not.toBe(oldBuildTsVersion);
  expect(packageJson.devDependencies?.['build-ts']).toBeUndefined();
});

test('keeps build-ts as a dev dependency when seed script uses a different hyphenated command', async () => {
  const oldBuildTsVersion = '0.0.1';
  const packageJson = await generatePackageJsonFrom({
    devDependencies: {
      'build-ts': oldBuildTsVersion,
    },
    scripts: {
      seed: 'build-ts-compiler run db/seed.ts && my-build-ts run db/seed.ts',
    },
  });

  expect(packageJson.dependencies?.['build-ts']).toBeUndefined();
  expect(packageJson.devDependencies?.['build-ts']).toMatch(/^\d+\.\d+\.\d+/u);
  expect(packageJson.devDependencies?.['build-ts']).not.toBe(oldBuildTsVersion);
});

test('keeps wb as a runtime dependency when postinstall uses it', async () => {
  const oldWbVersion = '0.0.1';
  const packageJson = await generatePackageJsonFrom({
    dependencies: {
      '@willbooster/wb': oldWbVersion,
    },
    scripts: {
      'gen-code': 'bun wb gen-code',
      postinstall: 'bun wb gen-code',
    },
  });

  expect(packageJson.dependencies?.['@willbooster/wb']).toMatch(/^\d+\.\d+\.\d+/u);
  expect(packageJson.dependencies?.['@willbooster/wb']).not.toBe(oldWbVersion);
});

test('leaves wb where a repository lists it only for development', async () => {
  const packageJson = await generatePackageJsonFrom({
    devDependencies: {
      '@willbooster/wb': '0.0.1',
    },
    scripts: {
      'db-migrate': 'bun wb db migrate --check-idempotency',
      postinstall: 'bun wb gen-code',
    },
  });

  expect(packageJson.dependencies?.['@willbooster/wb']).toBeUndefined();
  expect(packageJson.devDependencies?.['@willbooster/wb']).toMatch(/^\d+\.\d+\.\d+/u);
});

test('keeps wb as a runtime dependency when db-migrate uses it', async () => {
  const oldWbVersion = '0.0.1';
  const packageJson = await generatePackageJsonFrom({
    dependencies: {
      '@willbooster/wb': oldWbVersion,
    },
    scripts: {
      'db-migrate': 'bun wb db migrate --check-idempotency',
    },
  });

  expect(packageJson.dependencies?.['@willbooster/wb']).toMatch(/^\d+\.\d+\.\d+/u);
  expect(packageJson.dependencies?.['@willbooster/wb']).not.toBe(oldWbVersion);
  expect(packageJson.devDependencies?.['@willbooster/wb']).toBeUndefined();
});

test('preserves workspace: dependency specifiers in public packages', async () => {
  const packageJson = await generatePackageJsonFrom(
    {
      devDependencies: {
        '@willbooster/wb': 'workspace:^14.0.0',
      },
      workspaces: ['packages/*'],
    },
    { isRoot: true },
    {
      files: {
        'packages/wb/package.json': JSON.stringify({ name: '@willbooster/wb' }),
      },
    }
  );

  expect(packageJson.devDependencies?.['@willbooster/wb']).toBe('workspace:^14.0.0');
});

test('updates non-workspace dependency specifiers in public packages', async () => {
  const packageJson = await generatePackageJsonFrom(
    {
      devDependencies: {
        '@willbooster/wb': '0.0.1',
      },
      workspaces: ['packages/*'],
    },
    { isRoot: true },
    {
      files: {
        'packages/wb/package.json': JSON.stringify({ name: '@willbooster/wb' }),
      },
    }
  );

  expect(packageJson.devDependencies?.['@willbooster/wb']).toMatch(/^\d+\.\d+\.\d+$/u);
  expect(packageJson.devDependencies?.['@willbooster/wb']).not.toBe('0.0.1');
});

test('uses stable age-gated versions for generated dependencies when skipping installs', async () => {
  const packageJson = await generatePackageJsonFrom({}, { doesContainJava: true });

  expect(packageJson.devDependencies?.prettier).toMatch(/^\d+\.\d+\.\d+$/u);
});

// The types under .cloudflare/ are gitignored, so a fresh install must regenerate them.
test('normalizes managed scripts of a Cloudflare project to wb gen-code', async () => {
  const wranglerPackageJson = { devDependencies: { cf: '1.0.0' } };
  const packageJson = await generatePackageJsonFrom(
    { scripts: {}, ...wranglerPackageJson },
    {
      depending: genI18nTsDepending,
      isCloudflare: true,
      doesContainCloudflareConfig: true,
      packageJson: wranglerPackageJson,
    },
    { createI18nDir: true }
  );

  expect(packageJson.scripts).toMatchObject({
    'gen-code': 'bun wb gen-code',
    postinstall: 'bun wb gen-code',
  });
});

test.each(['wb gen-code', 'bunx wb gen-code', 'bun run wb gen-code'])(
  'rejects non-canonical gen-code command %s instead of duplicating generation',
  async (genCode) => {
    const scripts = { 'gen-code': genCode };
    const packageJson = await generatePackageJsonFrom({ scripts });

    expect(packageJson.scripts).toEqual(scripts);
  }
);

test.each([
  'npm run gen-code',
  'pnpm gen-code',
  'yarn run gen-code',
  'npm wb gen-code',
  'npx wb gen-code',
  'yarn wb gen-code',
])('rejects unsupported postinstall alias %s instead of duplicating generation', async (postinstall) => {
  const scripts = { 'gen-code': 'bun wb gen-code', postinstall };
  const packageJson = await generatePackageJsonFrom({ scripts }, { packageJson: { scripts } });

  expect(packageJson.scripts).toEqual(scripts);
});

// A wrapper around a CUSTOMIZED gen-code is the install-time entry point for BOTH the managed generation and the
// project's own steps. Replacing it with a bare `wb gen-code` would stop `build-assets` running on install;
// appending one would run every generator twice.
test('keeps a wrapper around a customized gen-code script', async () => {
  const packageJson = await generatePackageJsonFrom(
    {
      scripts: { 'gen-code': 'bun wb gen-code && bun run build-assets', postinstall: 'bun run gen-code' },
    },
    { depending: genI18nTsDepending },
    { createI18nDir: true }
  );

  expect(packageJson.scripts?.postinstall).toBe('bun run gen-code');
  expect(packageJson.scripts?.['gen-code']).toBe('bun wb gen-code && bun run build-assets');
});

// `wb gen-code` runs gen-i18n-ts with the package's own script or its own fixed defaults, so a direct call
// carrying custom arguments generates a DIFFERENT file and must survive.
test('preserves a customized gen-i18n-ts invocation appended to gen-code', async () => {
  const custom = 'gen-i18n-ts -i locales -o src/customI18n.ts -d en-US';
  const packageJson = await generatePackageJsonFrom(
    { scripts: { 'gen-code': `bun wb gen-code && ${custom}` }, dependencies: { 'gen-i18n-ts': '4.0.6' } },
    { depending: genI18nTsDepending },
    { createI18nDir: true }
  );

  expect(packageJson.scripts?.['gen-code']).toBe(`bun wb gen-code && ${custom}`);
});

// A step placed AFTER generation may consume the generated types, so the rewrite must not move it in front.
test('preserves the position of a custom step after generation', async () => {
  const packageJson = await generatePackageJsonFrom(
    {
      scripts: { 'gen-code': 'bun wb gen-code', postinstall: 'bun wb gen-code && bun run build-assets' },
    },
    { depending: genI18nTsDepending },
    { createI18nDir: true }
  );

  expect(packageJson.scripts?.postinstall).toBe('bun wb gen-code && bun run build-assets');
});

// `wb gen-code` also runs prisma, drizzle-kit check, and chakra typegen, so it must survive even where the
// worker-types generation is not wanted.
test('keeps a wb gen-code postinstall for a worker package without its own cf dependency', async () => {
  const wranglerPackageJson = {
    devDependencies: { 'drizzle-orm': '0.44.5' },
    scripts: { postinstall: 'bun wb gen-code' },
  };
  const packageJson = await generatePackageJsonFrom(
    { ...wranglerPackageJson },
    { isCloudflare: true, doesContainCloudflareConfig: true, packageJson: wranglerPackageJson }
  );

  expect(packageJson.scripts?.postinstall).toBe('bun wb gen-code');
});

// Silently dropping a project's own install step (e.g. applying patches) would break its install.
test('preserves custom postinstall segments', async () => {
  const packageJson = await generatePackageJsonFrom(
    { scripts: { 'gen-code': 'bun wb gen-code', postinstall: 'patch-package && bun run gen-code' } },
    { depending: genI18nTsDepending },
    { createI18nDir: true }
  );

  expect(packageJson.scripts?.postinstall).toBe('patch-package && bun wb gen-code');
});

// A project may append its own step to the managed `bun wb gen-code` (e.g. building extra deploy assets).
// Regenerating gen-code must keep that step instead of discarding it.
test('preserves project-specific steps appended to the managed gen-code script', async () => {
  const config = { depending: genI18nTsDepending };
  const expected = 'bun wb gen-code && bun wb dotenv -- build-ts run scripts/buildLessonImages.ts';
  const first = await generatePackageJsonFrom({ scripts: { 'gen-code': expected } }, config, { createI18nDir: true });
  expect(first.scripts?.['gen-code']).toBe(expected);

  // wbfy consumes its own output, so a second run must be a no-op.
  const second = await generatePackageJsonFrom({ scripts: { ...first.scripts } }, config, { createI18nDir: true });
  expect(second.scripts?.['gen-code']).toBe(expected);
});

// Without a gen-code script `wb gen-code` still has to run on install, but a project-owned postinstall step may
// generate the generators' own inputs, so it keeps running first.
test('runs wb gen-code after a project postinstall that has no gen-code script', async () => {
  const wranglerPackageJson = { devDependencies: { cf: '1.0.0' } };
  const packageJson = await generatePackageJsonFrom(
    { scripts: { postinstall: 'node scripts/writeDevVars.js' }, ...wranglerPackageJson },
    { isCloudflare: true, doesContainCloudflareConfig: true, packageJson: wranglerPackageJson }
  );

  expect(packageJson.scripts?.postinstall).toBe('node scripts/writeDevVars.js && bun wb gen-code');
  expect(packageJson.scripts?.['gen-code']).toBeUndefined();
});

test('keeps custom database scripts for drizzle projects', async () => {
  const packageJson = await generatePackageJsonFrom(
    {
      scripts: {
        'db-migrate': 'bun scripts/runDrizzleMigrationsToAllClients.ts',
      },
    },
    { depending: { ...createConfig().depending, drizzle: true } }
  );

  expect(packageJson.scripts).toMatchObject({
    'db-create-migration': 'bun wb db migrate-dev',
    'db-migrate': 'bun scripts/runDrizzleMigrationsToAllClients.ts',
    'db-view': 'bun wb db studio',
  });
});

test('updates generated database scripts when the repository switches frameworks', async () => {
  const packageJson = await generatePackageJsonFrom(
    {
      scripts: {
        'db-create-migration': 'bun wb prisma migrate-dev',
        'db-migrate': 'bun wb prisma migrate --check-idempotency',
        'db-view': 'bun wb prisma studio',
      },
    },
    { depending: { ...createConfig().depending, drizzle: true } }
  );

  expect(packageJson.scripts).toMatchObject({
    'db-create-migration': 'bun wb db migrate-dev',
    'db-migrate': 'bun wb db migrate --check-idempotency',
    'db-view': 'bun wb db studio',
  });
});

test('preserves custom wrapper bodies of managed db scripts that contain a wb db call', async () => {
  const wrapperScripts = {
    'db-create-migration': 'prepare-sqlite && wb db migrate-dev',
    'db-migrate': 'for t in a b; do DATABASE_URL=$t wb prisma migrate; done',
    // oxlint-disable-next-line no-template-curly-in-string -- the shell-default form under test
    'db-view': 'prepare-sqlite && WB_ENV=${WB_ENV:-development} wb db studio',
  };
  const packageJson = await generatePackageJsonFrom(
    { scripts: wrapperScripts },
    { depending: { ...createConfig().depending, prisma: true } }
  );

  expect(packageJson.scripts).toMatchObject(wrapperScripts);
  expect(packageJson.dependencies?.['@willbooster/wb']).toMatch(/^\d+\.\d+\.\d+/u);
});

test('uses bun runner for generated Python scripts in bun projects', async () => {
  const packageJson = await generatePackageJsonFrom(
    { scripts: {} },
    { doesContainUvLock: true },
    { files: { 'src/example.py': '', 'test/unit/test_example.py': '' } }
  );

  expect(packageJson.scripts).toMatchObject({
    'common/ci-setup': 'bun run setup-uv',
    'lint-fix': 'bun wb lint --fix',
    'setup-uv': 'uv sync --frozen',
  });
  expect(packageJson.scripts?.['common/ci-setup']).not.toContain('yarn');
  expect(packageJson.scripts?.['lint-fix']).not.toContain('yarn');
});

test('preserves a leading MISE_ENV prefix on a mise bridge script', async () => {
  const packageJson = await generatePackageJsonFrom(
    {
      scripts: {
        test: 'MISE_ENV=test mise run test',
      },
    },
    { miseTasks: { test: 'bun run playwright test' } }
  );

  expect(packageJson.scripts?.test).toBe('MISE_ENV=test mise run test');
});

test('preserves a quoted MISE_ENV value containing spaces on a mise bridge script', async () => {
  const packageJson = await generatePackageJsonFrom(
    {
      scripts: {
        test: 'MISE_ENV="test development" mise run test',
      },
    },
    { miseTasks: { test: 'bun run playwright test' } }
  );

  expect(packageJson.scripts?.test).toBe('MISE_ENV="test development" mise run test');
});

test('regenerates a plain mise bridge script without inventing an env prefix', async () => {
  const packageJson = await generatePackageJsonFrom(
    {
      scripts: {
        test: 'mise run test',
      },
    },
    { miseTasks: { test: 'bun run playwright test' } }
  );

  expect(packageJson.scripts?.test).toBe('mise run test');
});

test('moves a playwright imported at runtime to dependencies without Playwright Test', async () => {
  const packageJson = await generatePackageJsonFrom(
    { devDependencies: { playwright: '1.63.0' } },
    { depending: { ...createConfig().depending, playwrightRuntime: true }, isRoot: true }
  );

  expect(packageJson.dependencies?.playwright).toBe('1.63.0');
  expect(packageJson.devDependencies?.playwright).toBeUndefined();
});

test('never generates --bun scripts', async () => {
  const withPlaywright = await generatePackageJsonFrom(
    { scripts: {} },
    { depending: { ...createConfig().depending, playwrightTest: true } }
  );
  const withoutPlaywright = await generatePackageJsonFrom({ scripts: {} }, {});

  expect(withPlaywright.scripts?.['verify-full']).toBe('bun wb verify --full');
  expect(withoutPlaywright.scripts?.['verify-full']).toBe('bun wb verify --full');
  for (const scripts of [withPlaywright.scripts, withoutPlaywright.scripts]) {
    for (const command of Object.values(scripts ?? {})) {
      expect(command).not.toContain('--bun');
    }
  }
});

test('manages trustedDependencies correctly when store-incompatible packages are present', async () => {
  const packageJson = await generatePackageJsonFrom(
    {
      dependencies: {
        'drizzle-kit': '1.0.0',
      },
    },
    { isRoot: true }
  );

  expect(packageJson.trustedDependencies).toEqual(expect.arrayContaining(['drizzle-kit', 'lefthook']));
  expect(packageJson.trustedDependencies).toEqual([...(packageJson.trustedDependencies ?? [])].toSorted());
});

test('trusts @zoom/rtms so Bun installs its native binding', async () => {
  const packageJson = await generatePackageJsonFrom(
    {
      workspaces: ['packages/*'],
    },
    {
      isRoot: true,
      doesContainSubPackageJsons: true,
    },
    {
      files: {
        'packages/server/package.json': JSON.stringify({
          name: 'zoom-bot',
          dependencies: {
            '@zoom/rtms': '1.1.0',
          },
        }),
      },
    }
  );

  expect(packageJson.trustedDependencies).toContain('@zoom/rtms');
});

// wbfy fully owns trustedDependencies: packages whose lifecycle scripts must run get added to
// wbfy itself, so unmanaged entries are removed and the field is deleted when wbfy needs nothing.
test('removes custom trustedDependencies and deletes the field when wbfy needs no entries', async () => {
  const packageJson = await generatePackageJsonFrom(
    {
      dependencies: {},
      trustedDependencies: ['some-custom-dependency'],
    },
    { isRoot: true }
  );

  expect(packageJson.trustedDependencies).toBeUndefined();
});

// An explicit trustedDependencies list replaces Bun's default allow-list, so wbfy writes the
// ENTIRE default list alongside its own entries: uninstalled entries are inert, and no
// intersection with a (possibly missing or stale) lockfile can cover the transitive dependencies
// the final `bun install` resolves only after generation.
test('writes the entire default allow-list alongside wbfy-managed packages', async () => {
  const packageJson = await generatePackageJsonFrom(
    {
      dependencies: {
        'drizzle-kit': '1.0.0',
      },
      trustedDependencies: ['some-custom-dependency'],
    },
    { isRoot: true }
  );

  // Default-trusted packages must be present even though nothing is installed here.
  expect(packageJson.trustedDependencies).toEqual(
    expect.arrayContaining(['@railway/cli', 'drizzle-kit', 'esbuild', 'lefthook', 'node-pty'])
  );
  expect(packageJson.trustedDependencies?.length).toBeGreaterThan(300);
  expect(packageJson.trustedDependencies).not.toContain('some-custom-dependency');
});

test('cleans up wbfy-managed trustedDependencies when they are no longer declared', async () => {
  const packageJson = await generatePackageJsonFrom(
    {
      dependencies: {},
      trustedDependencies: ['@chakra-ui/react', 'drizzle-kit', 'lefthook'],
    },
    { isRoot: true }
  );

  expect(packageJson.trustedDependencies).toBeUndefined();
});

test('removes custom trustedDependencies while cleaning up wbfy-managed ones', async () => {
  const packageJson = await generatePackageJsonFrom(
    {
      dependencies: {},
      trustedDependencies: ['@chakra-ui/react', 'custom-pkg', 'drizzle-kit'],
    },
    { isRoot: true }
  );

  expect(packageJson.trustedDependencies).toBeUndefined();
});

// Even an explicitly empty (block-everything) list is user policy wbfy overrides: the field is
// wbfy-owned, and deleting it restores Bun's default allow-list.
test('deletes an explicitly empty trustedDependencies list', async () => {
  const packageJson = await generatePackageJsonFrom(
    {
      dependencies: {},
      trustedDependencies: [],
    },
    { isRoot: true }
  );

  expect(packageJson.trustedDependencies).toBeUndefined();
});

// @chakra-ui/cli v2's `chakra-cli tokens` writes into @chakra-ui/styled-system, not
// @chakra-ui/react, so trusting @chakra-ui/react there would be inert.
test('does not trust @chakra-ui/react for @chakra-ui/cli v2', async () => {
  const packageJson = await generatePackageJsonFrom(
    {
      dependencies: { '@chakra-ui/react': '^2.10.9' },
      devDependencies: { '@chakra-ui/cli': '^2.5.8' },
    },
    { isRoot: true }
  );

  expect(packageJson.trustedDependencies).toBeUndefined();
});

test('keeps a plain monorepo root private', async () => {
  const packageJson = await generatePackageJsonFrom(
    { name: 'monorepo', workspaces: ['packages/*'] },
    { isRoot: true, doesContainSubPackageJsons: true }
  );

  expect(packageJson.private).toBe(true);
});

test('creates the managed manifest for a repository without package.json', async () => {
  const packageJson = await generatePackageJsonFrom(
    {},
    { isRoot: true, doesContainPackageJson: false },
    { omitInitialPackageJson: true, skipAddingDeps: false }
  );

  expect(packageJson.name).toBeDefined();
  expect(packageJson.license).toBe('UNLICENSED');
  expect(packageJson.scripts?.cleanup).toBe('bun wb lint --fix --format');
  expect(packageJson.devDependencies?.['@willbooster/wb']).toMatch(/^\d+\.\d+\.\d+$/u);
  expect(packageJson.devDependencies?.lefthook).toMatch(/^\d+\.\d+\.\d+$/u);
});

// semantic-release 26 cannot load a plugin the project does not declare under Bun's isolated linker,
// so a missing declaration fails every release.
test('declares the semantic-release plugins listed in .releaserc.json', async () => {
  const dirPath = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'wbfy-releaserc-')));
  try {
    await fs.writeFile(
      path.join(dirPath, 'package.json'),
      JSON.stringify({ name: 'released-lib', devDependencies: { '@semantic-release/exec': '7.1.0' } })
    );
    await fs.writeFile(
      path.join(dirPath, '.releaserc.json'),
      JSON.stringify({
        branches: ['main'],
        plugins: [
          ['@semantic-release/commit-analyzer', { preset: 'conventionalcommits' }],
          '@semantic-release/release-notes-generator',
          '@semantic-release/exec',
        ],
      })
    );
    const config = await getPackageConfig(dirPath, { isRoot: true });
    if (!config) throw new Error('Expected a package config');

    await generatePackageJson(config, config, false);

    const { devDependencies } = JSON.parse(
      await fs.readFile(path.join(dirPath, 'package.json'), 'utf8')
    ) as GeneratedPackageJson;
    expect(devDependencies?.['@semantic-release/commit-analyzer']).toMatch(/^\d+\.\d+\.\d+$/u);
    expect(devDependencies?.['@semantic-release/release-notes-generator']).toMatch(/^\d+\.\d+\.\d+$/u);
    expect(devDependencies?.['@semantic-release/exec']).toBe('7.1.0');
  } finally {
    await fs.rm(dirPath, { force: true, recursive: true });
  }
});

// The npm CLI that @semantic-release/npm depends on bundles a vulnerable tar.
test('keeps the npm CLI out of the lockfile of a semantic-release repository', async () => {
  const dirPath = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'wbfy-npm-plugin-')));
  try {
    const packageJsonPath = path.join(dirPath, 'package.json');
    await fs.writeFile(
      packageJsonPath,
      JSON.stringify({
        name: 'released-lib',
        dependencies: { '@semantic-release/npm': '14.0.1' },
        devDependencies: {
          '@semantic-release/npm': '14.0.1',
          '@willbooster/wb': '25.0.0',
          'semantic-release': '26.0.3',
        },
        overrides: { undici: '8.14.1' },
      })
    );
    await fs.writeFile(
      path.join(dirPath, '.releaserc.json'),
      JSON.stringify({ branches: ['main'], plugins: ['@semantic-release/npm'] })
    );
    const config = await getPackageConfig(dirPath, { isRoot: true });
    if (!config) throw new Error('Expected a package config');

    await generatePackageJson(config, config, false);

    const { dependencies, devDependencies, overrides } = JSON.parse(
      await fs.readFile(packageJsonPath, 'utf8')
    ) as PackageJson;
    expect(overrides).toEqual({
      '@semantic-release/npm': `npm:@willbooster/wb@${devDependencies?.['@willbooster/wb']}`,
      undici: '8.14.1',
    });
    // Its `wb` command would take the place of the repository's own.
    expect({ ...dependencies, ...devDependencies }).not.toHaveProperty(['@semantic-release/npm']);
    await $`bun install`.cwd(dirPath).quiet();
    expect(await fs.readFile(path.join(dirPath, 'bun.lock'), 'utf8')).not.toContain('"npm@');
  } finally {
    await fs.rm(dirPath, { force: true, recursive: true });
  }
});

// @semantic-release/npm silently skips private packages, so forcing `private: true` on a
// publishing monorepo root (e.g. WillBoosterLab/llm-proxy) would stop releases without any error.
test('does not force private on a monorepo root released via @semantic-release/npm', async () => {
  const packageJson = await generatePackageJsonFrom(
    { name: '@willbooster-private/llm-proxy', private: false, workspaces: ['packages/*'] },
    {
      isRoot: true,
      doesContainSubPackageJsons: true,
      release: { branches: ['main'], plugins: [], npm: true, npmPublishesRoot: false },
    }
  );

  expect(packageJson.private).toBe(false);
});

test('allows a private monorepo root to become an explicitly published package', async () => {
  const packageJson = await generatePackageJsonFrom(
    { name: '@willbooster-private/llm-proxy', private: true, workspaces: ['packages/*'] },
    {
      isRoot: true,
      doesContainSubPackageJsons: true,
      release: { branches: ['main'], plugins: [], npm: true, npmPublishesRoot: true },
    }
  );

  expect(packageJson.private).toBeUndefined();
});

test('does not force private on a monorepo root with a publishConfig', async () => {
  const packageJson = await generatePackageJsonFrom(
    { name: 'published-monorepo', workspaces: ['packages/*'], publishConfig: { registry: 'https://npm.example.com' } },
    { isRoot: true, doesContainSubPackageJsons: true }
  );

  expect(packageJson.private).toBeUndefined();
});

test('allows a private monorepo root to gain an explicit publishConfig', async () => {
  const packageJson = await generatePackageJsonFrom(
    {
      name: 'published-monorepo',
      private: true,
      workspaces: ['packages/*'],
      publishConfig: { registry: 'https://npm.example.com' },
    },
    { isRoot: true, doesContainSubPackageJsons: true }
  );

  expect(packageJson.private).toBeUndefined();
});

test('pins the publish registry of a public-repo package to npmjs', async () => {
  const packageJson = await generatePackageJsonFrom({ name: 'public-lib', license: 'Apache-2.0' });

  expect(packageJson.publishConfig).toEqual({ access: 'public', registry: 'https://registry.npmjs.org/' });
});

test('keeps a deliberately different publish registry', async () => {
  const packageJson = await generatePackageJsonFrom({
    name: 'public-lib',
    license: 'Apache-2.0',
    publishConfig: { registry: 'https://npm.example.com/' },
  });

  expect(packageJson.publishConfig?.registry).toBe('https://npm.example.com/');
});

test('adds no publishConfig in a private repository', async () => {
  const packageJson = await generatePackageJsonFrom(
    { name: 'private-repo-lib', license: 'Apache-2.0' },
    { isPublicRepo: false }
  );

  expect(packageJson.publishConfig).toBeUndefined();
});

test('generates test/ci script running wb test-on-ci at the root', async () => {
  const packageJson = await generatePackageJsonFrom({ scripts: {} }, { isRoot: true });
  expect(packageJson.scripts?.['test/ci']).toBe('bun wb test-on-ci');
});

test('keeps only the --max-minutes limit of an existing test/ci script', async () => {
  const limited = await generatePackageJsonFrom(
    { scripts: { 'test/ci': 'bun wb test-on-ci --max-minutes 7.5' } },
    { isRoot: true }
  );
  expect(limited.scripts?.['test/ci']).toBe('bun wb test-on-ci --max-minutes 7.5');
  const wrapped = await generatePackageJsonFrom(
    { scripts: { 'test/ci': 'bun run setup && bun wb test-on-ci --max-minutes 7.5' } },
    { isRoot: true }
  );
  expect(wrapped.scripts?.['test/ci']).toBe('bun wb test-on-ci');
});

test('does not generate test/ci in a workspace package', async () => {
  const packageJson = await generatePackageJsonFrom({ scripts: {} }, { isRoot: false });
  expect(packageJson.scripts?.['test/ci']).toBeUndefined();
});

const jsRootConfig = { doesContainTypeScript: true, isRoot: true } as const;

test('downgrades a managed tool pin that the generated release-age gate rejects', async () => {
  const packageJson = await generatePackageJsonFrom(
    {
      devDependencies: { oxlint: '999.0.0' },
    },
    jsRootConfig,
    { skipAddingDeps: false }
  );

  expect(packageJson.devDependencies?.oxlint).toMatch(/^\d+\.\d+\.\d+/u);
  expect(packageJson.devDependencies?.oxlint).not.toBe('999.0.0');
}, 180_000);

test('removes TypeScript compilers from a repository without TypeScript', async () => {
  const withoutTypeScript = await generatePackageJsonFrom({
    devDependencies: {
      '@typescript/native-preview': '7.0.0-dev.20260707.2',
      typescript: '7.0.2',
    },
  });
  expect(withoutTypeScript.devDependencies?.['@typescript/native-preview']).toBeUndefined();
  expect(withoutTypeScript.devDependencies?.typescript).toBeUndefined();
});

test('keeps commands chained onto the generated test and verify-full scripts', async () => {
  const packageJson = await generatePackageJsonFrom(
    {
      scripts: {
        test: 'bun wb test && bun run test/analyzers',
        'verify-full': 'bun wb verify --full && bun run test/analyzers',
      },
    },
    jsRootConfig
  );

  expect(packageJson.scripts).toMatchObject({
    test: 'bun wb test && bun run test/analyzers',
    'verify-full': 'bun wb verify --full && bun run test/analyzers',
  });
});

test('does not discard project commands from an unrecognized chained test script', async () => {
  const packageJson = await generatePackageJsonFrom(
    { scripts: { test: 'bun run custom-test && mvn test' } },
    jsRootConfig
  );

  expect(packageJson.scripts?.test).toBe('bun run custom-test && mvn test');
});

test('keeps a command chained onto the generated test script with a newline', async () => {
  const packageJson = await generatePackageJsonFrom({ scripts: { test: 'bun wb test\nmvn test' } }, jsRootConfig);
  expect(packageJson.scripts?.test).toBe('bun wb test\nmvn test');
});

async function generatePackageJsonFrom(
  initialPackageJson: Record<string, unknown>,
  configOverrides: Parameters<typeof createConfig>[0] = {},
  options: {
    createI18nDir?: boolean;
    files?: Record<string, string>;
    omitInitialPackageJson?: boolean;
    skipAddingDeps?: boolean;
  } = {}
): Promise<GeneratedPackageJson> {
  const dirPath = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'wbfy-package-json-')));
  const packageJsonPath = path.join(dirPath, 'package.json');

  try {
    if (options.createI18nDir) {
      await fs.mkdir(path.join(dirPath, 'i18n'));
    }
    for (const [relativePath, content] of Object.entries(options.files ?? {})) {
      const filePath = path.join(dirPath, relativePath);
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath, content);
    }
    if (!options.omitInitialPackageJson) {
      await fs.writeFile(packageJsonPath, JSON.stringify(initialPackageJson));
    }

    const config = createConfig({
      packageJson: initialPackageJson as PackageJson,
      ...configOverrides,
      dirPath,
    });
    await generatePackageJson(config, config, options.skipAddingDeps ?? true);

    return JSON.parse(await fs.readFile(packageJsonPath, 'utf8')) as GeneratedPackageJson;
  } finally {
    await fs.rm(dirPath, { force: true, recursive: true });
  }
}
