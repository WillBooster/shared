import { expect, test } from 'bun:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { spawnAsync } from '@willbooster/shared-lib-node/src';

import releaseAgeGate from '../../configs/releaseAgeGate.json' with { type: 'json' };
import { getWbfyDirPath } from '../../src/utils/version.js';

test('packed wbfy refreshes the global and repository gates without fetching any other WillBooster package', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'wbfy-packed-'));
  try {
    const tarball = await packWbfy(home);
    const registry = await spawnAsync('npm', ['config', 'get', 'registry'], {
      cwd: path.resolve(getWbfyDirPath(), '../..'),
    });
    expect(registry.status, registry.stderr).toBe(0);
    const { origin, pathname } = new URL(registry.stdout.trim());
    const bunfig = path.join(home, '.bunfig.toml');
    // Keep the scoped registry unreachable so a redundant dependency still fails after it ages past the gate.
    await fs.writeFile(
      bunfig,
      `[install]
registry = "${origin}${pathname}"
minimumReleaseAge = 604800
minimumReleaseAgeExcludes = ["@willbooster/wbfy"]

[install.scopes]
"@willbooster" = "http://127.0.0.1:1/"
`
    );
    const options = {
      cwd: home,
      timeout: 240_000,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        CARGO_HOME: path.join(home, '.cargo'),
        BUN_INSTALL_CACHE_DIR: path.join(home, 'cache'),
      },
    };
    const wbfy = ['x', '--package', tarball, 'wbfy'];
    const result = await spawnAsync('bun', [...wbfy, 'apply-release-age-gate'], options);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(Bun.TOML.parse(await fs.readFile(bunfig, 'utf8'))).toMatchObject({
      install: { minimumReleaseAgeExcludes: expect.arrayContaining(releaseAgeGate.excludes) },
    });
    await fs.writeFile(path.join(home, 'package.json'), '{}');
    await fs.writeFile(path.join(home, 'bunfig.toml'), '[install]\nminimumReleaseAge = 604800\n');
    const refresh = await spawnAsync('bun', [...wbfy, 'update-release-age-excludes', '@willbooster/new'], options);
    expect(JSON.parse(refresh.stdout), refresh.stderr).toEqual({ inHouse: ['@willbooster/new'], thirdParty: [] });
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
}, 300_000);

async function packWbfy(home: string): Promise<string> {
  const cwd = getWbfyDirPath();
  const staging = path.join(home, 'package');
  const build = await spawnAsync('bun', ['run', 'build', '--out-dir', path.join(staging, 'dist')], { cwd });
  expect(build.status, build.stdout + build.stderr).toBe(0);
  for (const entry of ['package.json', 'bin', 'configs', 'LICENSE', 'NOTICE', 'README.md']) {
    await fs.cp(path.join(cwd, entry), path.join(staging, entry), { recursive: true });
  }
  const pack = await spawnAsync('npm', ['pack', '--silent', '--ignore-scripts'], { cwd: staging });
  expect(pack.status, pack.stdout + pack.stderr).toBe(0);
  return path.join(staging, pack.stdout.trim());
}
