import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { spawnAsync, type SpawnAsyncReturns } from '@willbooster/shared-lib-node/src';

const cliPath = path.join(import.meta.dir, '../../src/index.ts');
const cratesIo = 'registry+https://github.com/rust-lang/crates.io-index';
const runtime = 'willbooster-tree-sitter';
const checksum = 'a'.repeat(64);

test('admits the approved crate only when the new third-party dependency satisfies the age gate', async () => {
  const tmpPath = path.resolve(import.meta.dir, '../../../../.tmp');
  await mkdir(tmpPath, { recursive: true });
  const fixturePath = await mkdtemp(path.join(tmpPath, 'cargo-update-approved-'));
  try {
    const original = crateEntry(runtime, '29.0.0');
    const updated = crateEntry(runtime, '30.0.0') + crateEntry('third-party', '30.0.0');
    const lockPath = path.join(fixturePath, 'Cargo.lock');
    const candidatePath = path.join(fixturePath, 'resolved.lock');
    const preloadPath = path.join(fixturePath, 'registry.ts');
    const cargoHome = path.join(fixturePath, 'cargo-home');
    await mkdir(cargoHome);
    const env = { ...process.env, CARGO_HOME: cargoHome, PATH: `${fixturePath}:${process.env.PATH}` };
    await Promise.all([
      writeFile(lockPath, original),
      writeFile(
        path.join(fixturePath, 'cargo'),
        `#!/bin/sh
case "$1" in
  --version) echo 'cargo 1.100.0';;
  locate-project) echo "$PWD/Cargo.toml";;
  update)
    candidate=$(printf '%s' "$3" | cut -d '"' -f 2)
    cp "$PWD/resolved.lock" "$candidate";;
  *) exit 1;;
esac
`,
        { mode: 0o755 }
      ),
      writeFile(
        preloadPath,
        `globalThis.fetch = async (url) => {
  const name = new URL(url).pathname.split('/').at(-1);
  return new Response(JSON.stringify({
    name,
    vers: '30.0.0',
    cksum: '${checksum}',
    pubtime: name === 'third-party' ? process.env.WBFY_TEST_THIRD_PARTY_PUBTIME : new Date().toISOString(),
    yanked: false,
  }));
};
`
      ),
    ]);

    const run = (thirdPartyPublishTime: string): Promise<SpawnAsyncReturns> =>
      spawnAsync(process.execPath, ['--preload', preloadPath, cliPath, 'cargo-update-approved', runtime, '30.0.0'], {
        cwd: fixturePath,
        env: { ...env, WBFY_TEST_THIRD_PARTY_PUBTIME: thirdPartyPublishTime },
      });
    await writeFile(candidatePath, updated);
    const rejected = await run(new Date().toISOString());
    expect(rejected.status).toBe(1);
    expect(rejected.stderr).toContain('third-party@30.0.0 is younger');
    expect(await readFile(lockPath, 'utf8')).toBe(original);

    const accepted = await run('2000-01-01T00:00:00Z');
    expect(accepted.status).toBe(0);
    expect(await readFile(lockPath, 'utf8')).toBe(updated);
  } finally {
    await rm(fixturePath, { recursive: true, force: true });
  }
});

function crateEntry(name: string, version: string): string {
  return `[[package]]
name = "${name}"
version = "${version}"
source = "${cratesIo}"
checksum = "${checksum}"

`;
}
