import { expect, test } from 'bun:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { spawnAsync } from '@willbooster/shared-lib-node/src';

import { bunMinimumReleaseAgeExcludes, bunMinimumReleaseAgeSeconds } from '../../src/generators/bunfig.js';
import { getWbfyDirPath } from '../../src/utils/version.js';

test('packed wbfy refreshes a stale gate without fetching any other WillBooster package', async () => {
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
minimumReleaseAge = ${bunMinimumReleaseAgeSeconds}
minimumReleaseAgeExcludes = ["@willbooster/wbfy"]

[install.scopes]
"@willbooster" = "http://127.0.0.1:1/"
`
    );
    const result = await spawnAsync('bun', ['x', '--package', tarball, 'wbfy', 'apply-release-age-gate'], {
      cwd: home,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        CARGO_HOME: path.join(home, '.cargo'),
        BUN_INSTALL_CACHE_DIR: path.join(home, 'cache'),
      },
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(Bun.TOML.parse(await fs.readFile(bunfig, 'utf8'))).toMatchObject({
      install: { minimumReleaseAgeExcludes: bunMinimumReleaseAgeExcludes },
    });
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
}, 120_000);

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
