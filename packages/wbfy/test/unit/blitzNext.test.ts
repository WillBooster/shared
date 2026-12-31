import { expect, setDefaultTimeout, test } from 'bun:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';

import semver from 'semver';
import { z } from 'zod';

import { generatePackageJson } from '../../src/generators/packageJson.js';
import { generateRenovateJsonc } from '../../src/generators/renovateJsonc.js';
import { getPackageConfig } from '../../src/packageConfig.js';

setDefaultTimeout(120_000);

const manifestSchema = z.object({
  dependencies: z.record(z.string(), z.string()),
  devDependencies: z.record(z.string(), z.string()).optional(),
  scripts: z.record(z.string(), z.string()),
});
const renovateSchema = z.object({
  packageRules: z
    .array(
      z.object({
        allowedVersions: z.string().optional(),
        matchFileNames: z.array(z.string()).optional(),
        matchPackageNames: z.array(z.string()),
      })
    )
    .optional(),
});

test('restricts Renovate to the Next.js major of each Blitz manifest in a mixed workspace repository', async () => {
  await fs.mkdir('.tmp', { recursive: true });
  const root = await fs.mkdtemp(path.resolve('.tmp/blitz-workspaces-'));
  try {
    const manifests = {
      'package.json': { name: 'root', private: true, workspaces: ['packages/*'] },
      'packages/blitz-app/package.json': { name: 'blitz-app', dependencies: { blitz: '2.2.4', next: '16.3.6' } },
      'packages/older-blitz-app/package.json': {
        name: 'older-blitz-app',
        dependencies: { blitz: '2.2.4', next: '15.5.4' },
      },
      'packages/next-app/package.json': { name: 'next-app', dependencies: { next: '16.3.6' } },
    };
    const configs = [];
    for (const [fileName, manifest] of Object.entries(manifests)) {
      const filePath = path.join(root, fileName);
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath, JSON.stringify(manifest));
      const config = await getPackageConfig(path.dirname(filePath), { isRoot: fileName === 'package.json' });
      assert.ok(config);
      configs.push(config);
    }
    const rootConfig = configs[0];
    assert.ok(rootConfig);
    for (const config of configs) await generatePackageJson(config, rootConfig, true);
    await generateRenovateJsonc(rootConfig, configs);
    const renovatePath = path.join(root, 'renovate.jsonc');
    const renovate = renovateSchema.parse(await Bun.file(renovatePath).json());
    for (const config of configs.slice(1)) {
      const manifestPath = path.join(config.dirPath, 'package.json');
      const generated = manifestSchema.parse(await Bun.file(manifestPath).json());
      const version = generated.dependencies.next;
      assert.ok(version);
      const rules = renovate.packageRules?.filter((entry) =>
        entry.matchFileNames?.includes(path.relative(root, manifestPath))
      );
      expect(rules?.map((rule) => rule.allowedVersions)).toEqual(
        config.depending.blitz ? [`${semver.major(version)}.x`] : []
      );
    }
    const firstRenovate = await fs.readFile(renovatePath, 'utf8');
    await generateRenovateJsonc(rootConfig, configs);
    expect(await fs.readFile(renovatePath, 'utf8')).toBe(firstRenovate);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('pins a stable Next.js release of the major that a Blitz manifest declares and leaves plain Next.js apps alone', async () => {
  await fs.mkdir('.tmp', { recursive: true });
  const root = await fs.mkdtemp(path.resolve('.tmp/blitz-next-'));
  try {
    const manifests = [
      { major: 16, dependencies: { blitz: '2.2.4', next: '16.3.6' } },
      { major: 15, dependencies: { blitz: '2.2.4', next: '^15.0.0' } },
      { major: 16, dependencies: { blitz: '2.2.4' }, devDependencies: { next: '16.3.6' } },
      { major: 15, dependencies: { blitz: '2.2.4', next: '14.2.0' } },
      { major: 15, dependencies: { blitz: '2.2.4' } },
      { major: 16, dependencies: { next: '16.3.6' } },
    ];
    for (const [index, { major, ...manifest }] of manifests.entries()) {
      const dirPath = path.join(root, String(index));
      await fs.mkdir(dirPath);
      const packageJsonPath = path.join(dirPath, 'package.json');
      await fs.writeFile(
        packageJsonPath,
        JSON.stringify({
          name: 'app',
          private: true,
          scripts: {
            build: 'prisma generate && next build',
            start: `wb dotenv -- next dev${major === 15 ? ' --webpack' : ' --turbopack'} -p 3000`,
            clean: 'rm -rf .next build',
          },
          ...manifest,
        })
      );
      const config = await getPackageConfig(dirPath, { isRoot: true });
      assert.ok(config);
      await generatePackageJson(config, config, true);
      await generateRenovateJsonc(config);
      const generated = manifestSchema.parse(await Bun.file(packageJsonPath).json());
      const nextVersion = generated.dependencies.next;
      assert.ok(nextVersion);
      if (manifest.dependencies.blitz) {
        expect(semver.valid(nextVersion)).toBe(nextVersion);
        expect(semver.major(nextVersion)).toBe(major);
        expect(semver.prerelease(nextVersion)).toBeNull();
        expect(generated.devDependencies?.next).toBeUndefined();
      } else {
        assert.ok(manifest.dependencies.next);
        expect(nextVersion).toBe(manifest.dependencies.next);
      }
      const renovatePath = path.join(dirPath, 'renovate.jsonc');
      const renovate = renovateSchema.parse(await Bun.file(renovatePath).json());
      const rule = renovate.packageRules?.find((entry) => entry.matchPackageNames.includes('next'));
      if (manifest.dependencies.blitz) {
        assert.ok(rule?.allowedVersions);
        expect(semver.satisfies(nextVersion, rule.allowedVersions)).toBe(true);
        expect(rule.allowedVersions).toBe(`${major}.x`);
      } else {
        expect(rule).toBeUndefined();
      }
      const webpackFlag = manifest.dependencies.blitz && major === 16 ? ' --webpack' : '';
      const scripts = {
        build: `prisma generate && next build${webpackFlag}`,
        start: `wb dotenv -- next dev${manifest.dependencies.blitz ? webpackFlag : ' --turbopack'} -p 3000`,
        clean: 'rm -rf .next build',
      };
      expect(generated.scripts).toMatchObject(scripts);
      const firstRenovate = await fs.readFile(renovatePath, 'utf8');
      await generatePackageJson(config, config, true);
      await generateRenovateJsonc(config);
      const repeated = manifestSchema.parse(await Bun.file(packageJsonPath).json());
      expect(repeated.dependencies.next).toBe(nextVersion);
      expect(repeated.scripts).toMatchObject(scripts);
      expect(repeated.devDependencies?.next).toBeUndefined();
      expect(await fs.readFile(renovatePath, 'utf8')).toBe(firstRenovate);
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('replaces an existing Renovate rule that duplicates the Blitz Next.js rule', async () => {
  await fs.mkdir('.tmp', { recursive: true });
  const root = await fs.mkdtemp(path.resolve('.tmp/blitz-renovate-'));
  try {
    const variantRule = {
      matchPackageNames: ['next'],
      matchFileNames: ['package.json'],
      matchUpdateTypes: ['major'],
      enabled: false,
    };
    await fs.writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'app', private: true, dependencies: { blitz: '2.2.4', next: '16.3.6' } })
    );
    await fs.writeFile(
      path.join(root, 'renovate.jsonc'),
      JSON.stringify({
        packageRules: [
          { matchPackageNames: ['next'], matchFileNames: ['package.json'], allowedVersions: '14.x' },
          {
            description: 'Keep Blitz apps on Next.js 15',
            matchPackageNames: ['next'],
            matchFileNames: ['apps/former/package.json'],
            allowedVersions: '15.x',
          },
          variantRule,
        ],
      })
    );
    const config = await getPackageConfig(root, { isRoot: true });
    assert.ok(config);
    await generateRenovateJsonc(config);

    const renovate = z
      .object({ packageRules: z.array(z.unknown()) })
      .parse(await Bun.file(path.join(root, 'renovate.jsonc')).json());
    expect(renovate.packageRules).toEqual([
      variantRule,
      {
        description: 'Keep Blitz apps on Next.js 16',
        matchPackageNames: ['next'],
        matchFileNames: ['package.json'],
        allowedVersions: '16.x',
      },
    ]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
