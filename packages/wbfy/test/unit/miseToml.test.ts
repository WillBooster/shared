import { afterEach, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

import { spawnAsync } from '@willbooster/shared-lib-node/src';
import semver from 'semver';
import { z } from 'zod';

import wbPackageJson from '../../../wb/package.json' with { type: 'json' };
import releaseAgeGate from '../../configs/releaseAgeGate.json' with { type: 'json' };
import { generateMiseToml, minimumBunVersion, minimumPinnedNodeVersion } from '../../src/generators/miseToml.js';
import { fsUtil } from '../../src/utils/fsUtil.js';
import { createConfig } from '../helpers/testConfig.js';

// setRootDirPath is process-wide state: leaving a deleted temporary directory behind would confine
// any later test sharing this worker to a repository root that no longer exists.
afterEach(() => {
  fsUtil.setRootDirPath(undefined);
});

async function generateFrom(files: Record<string, string>, expectedSuccess = true): Promise<string> {
  fs.mkdirSync('.tmp', { recursive: true });
  const dirPath = fs.mkdtempSync(path.resolve('.tmp', 'wbfy-mise-'));
  try {
    fs.writeFileSync(path.join(dirPath, 'package.json'), JSON.stringify({ name: 'example' }));
    for (const [fileName, content] of Object.entries(files)) {
      fs.writeFileSync(path.join(dirPath, fileName), content);
    }
    fsUtil.setRootDirPath(dirPath);
    expect(await generateMiseToml(createConfig({ dirPath }))).toBe(expectedSuccess);
    return fs.readFileSync(path.join(dirPath, 'mise.toml'), 'utf8');
  } finally {
    fs.rmSync(dirPath, { force: true, recursive: true });
  }
}

function miseToml(node: string, bun: string, fnoxLine: string): string {
  return `# Toolchain\n[tools]\nnode = "${node}"\nbun = "${bun}" # inline\npython = "3.12.0"\n${fnoxLine}\n# Tasks\n[tasks.hello]\n# Multi-line on purpose.\nrun = """\necho hello\n"""\n`;
}

test('requires the Bun that wb requires', () => {
  // wbfy installs the latest wb, so a lower minimum could leave mise.toml and the images too old for it.
  expect(wbPackageJson.engines.bun).toBe(`>=${minimumBunVersion}`);
});

test('refuses to raise Bun while no release that wb accepts is old enough', async () => {
  fs.mkdirSync('.tmp', { recursive: true });
  const dirPath = fs.mkdtempSync(path.resolve('.tmp', 'wbfy-mise-'));
  const originalPath = process.env.PATH;
  try {
    // What mise answers during the waiting time of the minimum version. Without the wait it offers a version that would do.
    fs.writeFileSync(
      path.join(dirPath, 'mise'),
      `#!/bin/sh
case "$*" in
  *"--minimum-release-age ${releaseAgeGate.days}d bun") echo 1.4.5 ;;
  *) echo 99.0.0 ;;
esac
`,
      { mode: 0o755 }
    );
    process.env.PATH = `${dirPath}${path.delimiter}${originalPath}`;
    const content = miseToml('24.22.1', '1.4.5', '');
    fs.writeFileSync(path.join(dirPath, 'mise.toml'), content);
    fsUtil.setRootDirPath(dirPath);
    expect(await generateMiseToml(createConfig({ dirPath }))).toBe(false);
    expect(fs.readFileSync(path.join(dirPath, 'mise.toml'), 'utf8')).toBe(content);
  } finally {
    process.env.PATH = originalPath;
    fs.rmSync(dirPath, { force: true, recursive: true });
  }
});

test.each([
  `[tools.bun]\nversion = "1.4.0"\n# Keep setup\npostinstall = "bun run setup"\n`,
  `[tools]\nbun = { version = "1.4.0", os = [\n  "macos", # local only\n] }\n`,
])(
  'keeps structured Bun options and comments intact in %s',
  async (content) => {
    expect(await generateFrom({ 'mise.toml': content }, false)).toBe(content);
  },
  60_000
);

test('updates Node.js 26, Bun, and fnox without downgrading newer pins or rewriting the rest of the file', async () => {
  // Require successful live lookups: accepting original pins would let a broken updater pass.
  const { stdout: latestNodeOutput } = await spawnAsync('mise', ['--no-config', 'latest', 'node@26']);
  const { stdout: latestBunOutput } = await spawnAsync('mise', [
    '--no-config',
    'latest',
    '--minimum-release-age',
    `${releaseAgeGate.days}d`,
    'bun',
  ]);
  const { stdout: latestFnoxOutput } = await spawnAsync('mise', ['--no-config', 'latest', 'fnox']);
  const latestNode = latestNodeOutput.trim();
  const latestBun = latestBunOutput.trim();
  const latestFnox = latestFnoxOutput.trim();
  // Keeps a minimum from being released before every repository can get that Bun.
  expect(semver.gte(latestBun, minimumBunVersion)).toBe(true);
  const content = await generateFrom({ 'mise.toml': miseToml('24.22.1', '1.4.5', ''), 'fnox.toml': '' });
  const { tools } = z.object({ tools: z.object({ node: z.string(), bun: z.string() }) }).parse(Bun.TOML.parse(content));

  for (const [pinned, latest, minimum] of [
    [tools.node, latestNode, minimumPinnedNodeVersion],
    [tools.bun, latestBun, minimumBunVersion],
  ] as const) {
    expect(semver.gte(pinned, latest)).toBe(true);
    expect(semver.gte(pinned, minimum)).toBe(true);
    expect([latest, minimum]).toContain(pinned);
  }
  expect(content).toBe(miseToml(tools.node, tools.bun, `fnox = "${latestFnox}"\n`));
  expect(await generateFrom({ 'mise.toml': content, 'fnox.toml': '' })).toBe(content);

  const otherSettings = '[tools]\npython = "3.12.0"\n\n# Tasks\n[tasks.hello]\nrun = "echo hello"\n';
  const inserted = await generateFrom({ 'mise.toml': otherSettings });
  expect(Bun.TOML.parse(inserted)).toMatchObject({ tools: { node: tools.node, bun: tools.bun } });
  expect(inserted.replaceAll(/^(?:node|bun) = "[^"]*"\n/gmu, '')).toBe(otherSettings);

  const newerNode = semver.inc(tools.node, 'patch');
  const newerBun = semver.inc(tools.bun, 'patch');
  const newerFnox = semver.inc(latestFnox, 'patch');
  const newerContent = await generateFrom({
    'mise.toml': `[tools]\nnode = "${newerNode}"\nbun = "${newerBun}"\nfnox = "${newerFnox}"\n`,
    'fnox.toml': '',
  });
  expect(Bun.TOML.parse(newerContent)).toEqual({
    tools: { node: newerNode, bun: newerBun, fnox: newerFnox },
  });
}, 60_000);
