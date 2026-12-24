import { afterEach, beforeAll, expect, it } from 'bun:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';

import { spawnAsync } from '@willbooster/shared-lib-node/src';

import { buildWb } from '../helpers/build.js';

const cliPath = path.resolve('bin/index.js');
const fixturePaths: string[] = [];

beforeAll(buildWb, 120_000);

afterEach(async () => {
  await Promise.all(fixturePaths.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

it.each([
  { bunxExitCode: 0, status: 0, isListed: true },
  { bunxExitCode: 1, status: 0, isListed: false },
  { bunxExitCode: 3, status: 1, isListed: false },
])(
  'verifies changed Markdown files only where the check runs (bunx exits with $bunxExitCode)',
  async ({ bunxExitCode, isListed, status }) => {
    const dir = await createFixture(bunxExitCode);
    const result = await spawnAsync('node', [cliPath, 'verify'], {
      cwd: dir,
      env: { ...process.env, PATH: `${path.join(dir, 'bin')}${path.delimiter}${process.env.PATH}` },
      timeout: 30_000,
    });
    const stdout = stripVTControlCharacters(result.stdout);
    expect(result.status, stdout + result.stderr).toBe(status);
    expect(stdout.includes('check-wording  ')).toBe(isListed);
    const bunxArguments = await fs.readFile(path.join(dir, 'bunx-arguments.txt'), 'utf8');
    expect(bunxArguments.trimEnd().split('\n')).toEqual([
      '@willbooster-private/agentic-workflows',
      'check-wording',
      '--',
      'changed.md',
      'new file.md',
    ]);
    expect(stdout.includes('changed.md:1: unnatural')).toBe(status !== 0);
    expect(await fs.readFile(path.join(dir, '.wb', 'verify.log'), 'utf8')).toContain('changed.md:1: unnatural');
  },
  60_000
);

/** A git repository that changes a Markdown file of its `origin/HEAD` commit and adds another. */
async function createFixture(bunxExitCode: number): Promise<string> {
  const tmp = path.resolve('.tmp');
  await fs.mkdir(tmp, { recursive: true });
  const dir = await fs.mkdtemp(path.join(tmp, 'wording-check-'));
  fixturePaths.push(dir);
  await fs.writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'wording-check-fixture', packageManager: 'bun@1.4.2' })
  );
  await fs.writeFile(path.join(dir, '.gitignore'), '.wb/\nbin/\nbunx-arguments.txt\n');
  await fs.writeFile(path.join(dir, '.textlintignore'), 'received.md\n');
  await fs.writeFile(path.join(dir, 'unchanged.md'), '# Unchanged\n');
  await fs.writeFile(path.join(dir, 'changed.md'), '# Before\n');
  await fs.mkdir(path.join(dir, 'bin'));
  await fs.writeFile(
    path.join(dir, 'bin', 'bunx'),
    `#!/bin/sh\nprintf '%s\\n' "$@" > bunx-arguments.txt\necho 'changed.md:1: unnatural'\nexit ${bunxExitCode}\n`,
    { mode: 0o755 }
  );
  const identity = ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false'];
  for (const args of [
    ['init', '--quiet'],
    ['add', '.'],
    [...identity, 'commit', '--quiet', '--no-verify', '-m', 'init'],
    ['update-ref', 'refs/remotes/origin/HEAD', 'HEAD'],
  ]) {
    const { status, stderr } = await spawnAsync('git', args, { cwd: dir });
    expect(status, stderr).toBe(0);
  }
  await fs.writeFile(path.join(dir, 'changed.md'), '# After\n');
  await fs.writeFile(path.join(dir, 'new file.md'), '# New\n');
  await fs.writeFile(path.join(dir, 'received.md'), '# Received\n');
  return dir;
}
