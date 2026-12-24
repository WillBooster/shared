import { afterEach, beforeAll, expect, it } from 'bun:test';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';

import type { SpawnAsyncReturns } from '@willbooster/shared-lib-node/src';
import { spawnAsync } from '@willbooster/shared-lib-node/src';

import { buildWb } from '../helpers/build.js';

const cliPath = path.resolve('bin/index.js');
const fixturePaths: string[] = [];

beforeAll(buildWb, 120_000);

afterEach(async () => {
  await Promise.all(fixturePaths.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

it.each([false, true])(
  'keeps successful output concise and saves raw output (full=%p)',
  async (full) => {
    const dir = await createFixture();
    const logPath = path.join(dir, '.wb', full ? 'verify-full.log' : 'verify.log');
    await fs.mkdir(path.dirname(logPath), { recursive: true });
    await fs.writeFile(logPath, 'PREVIOUS_RUN');
    const result = await runCli(dir, ['verify', ...(full ? ['--full'] : [])]);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain('Verified in');
    expect(result.stdout).toContain(logPath);
    expect(result.stdout).not.toContain('RAW_GENERATOR');
    expect(result.stdout).not.toContain('RAW_TEST');
    const log = await fs.readFile(logPath, 'utf8');
    expect(log).toContain('RAW_GENERATOR_STDOUT');
    expect(log).toContain('RAW_GENERATOR_STDERR');
    expect(log).not.toContain('PREVIOUS_RUN');
    expect(log).toContain('Verified in');
    expect(stripVTControlCharacters(log)).toMatch(/✔ typecheck/);
    if (full) expect(log).toContain('RAW_TEST_STDOUT');
    else expect(log).not.toContain('RAW_TEST_STDOUT');
  },
  60_000
);

it('fails full verification on slide text errors and saves their source locations', async () => {
  const dir = await createFixture();
  const deckPath = path.join(dir, 'intro.slidev.md');
  await fs.writeFile(deckPath, '# 検証\n\n- ﾃｽﾄ\n');
  // Keeps the wording check of the new deck from downloading the private package.
  const stubDir = path.join(dir, '.wb', 'bin');
  await fs.mkdir(stubDir, { recursive: true });
  await fs.writeFile(path.join(stubDir, 'bunx'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const result = await runCli(dir, ['verify', '--full'], {
    ...process.env,
    PATH: `${stubDir}${path.delimiter}${process.env.PATH}`,
  });
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stdout).toContain('Failed step: slidev-check (exit code 1)');
  const log = await fs.readFile(path.join(dir, '.wb/verify-full.log'), 'utf8');
  expect(log).toContain(`${deckPath}:3:3:`);
  expect(log).toContain('(no-hankaku-kana)');
  expect(log).not.toContain('RAW_TEST_STDOUT');
}, 60_000);

it('shows the failed test step without earlier successful steps', async () => {
  const dir = await createFixture();
  await fs.writeFile(
    path.join(dir, 'test/unit/example.test.ts'),
    `import { test, expect } from 'bun:test';
test('failure', () => {
  console.log('FAILURE_STDOUT');
  console.error('FAILURE_STDERR');
  expect('actual').toBe('expected');
});`
  );
  const result = await runCli(dir, ['verify', '--full']);
  expect(result.status).toBe(1);
  const log = await fs.readFile(path.join(dir, '.wb/verify-full.log'), 'utf8');
  for (const text of ['FAILURE_STDOUT', 'FAILURE_STDERR', 'expected', 'actual']) {
    expect(result.stdout + result.stderr).toContain(text);
    expect(log).toContain(text);
  }
  expect(result.stdout).not.toContain('Verified in');
  expect(result.stdout).toContain('Failed step: test (exit code 1)');
  expect(result.stdout).not.toContain('RAW_GENERATOR');
  expect(log).toContain('RAW_GENERATOR_STDOUT');
}, 60_000);

it.each(['bytes', 'lines'])(
  'bounds failure output by %s and preserves the full log and exit code',
  async (limit) => {
    const dir = await createFixture();
    // The marker shares stdout with the preceding output: wb reads stdout and stderr through separate
    // pipes, so a marker on stderr can arrive first and fall outside the retained tail.
    await fs.writeFile(
      path.join(dir, 'generate.ts'),
      `console.log(${JSON.stringify(limit === 'bytes' ? 'LARGE_MARKER'.repeat(20_000) : Array.from({ length: 200 }, (_, i) => `FAILURE_LINE_${i}`).join('\n'))});
console.log('LAST_FAILURE_MARKER');
process.exit(7);`
    );
    const result = await runCli(dir, ['verify']);
    expect(result.status).toBe(7);
    expect(result.stdout).toContain('Failed step: gen-code (exit code 7)');
    expect(result.stdout).toContain('Output truncated');
    expect(Buffer.byteLength(result.stdout)).toBeLessThan(17 * 1024);
    expect(result.stdout).toContain('LAST_FAILURE_MARKER');
    expect(result.stdout).toContain('Verification failed. Full log:');
    const log = await fs.readFile(path.join(dir, '.wb/verify.log'), 'utf8');
    if (limit === 'bytes') {
      // `bun run` writes these lines to stderr, which wb reads through its own pipe, so either can land
      // between two stdout chunks and split a marker.
      const stdoutLog = log
        .replace('$ bun generate.ts\n', '')
        .replace('error: script "gen-code" exited with code 7\n', '');
      expect(stdoutLog.match(/LARGE_MARKER/g)).toHaveLength(20_000);
    } else {
      expect(log).toContain('FAILURE_LINE_0\n');
      expect(result.stdout).not.toContain('FAILURE_LINE_0\n');
      expect(result.stdout).toContain('FAILURE_LINE_199');
      expect(result.stdout.match(/FAILURE_LINE_/g)!.length).toBeLessThanOrEqual(100);
    }
  },
  60_000
);

it('saves raw output before completion, including when verification is killed', async () => {
  const dir = await createFixture();
  await fs.writeFile(
    path.join(dir, 'generate.ts'),
    `console.log('RAW_BEFORE_FINISH');
console.error('RAW_ERROR_BEFORE_FINISH');
while (!(await Bun.file('release').exists())) await Bun.sleep(10);`
  );
  const logPath = path.join(dir, '.wb/verify.log');
  const child = spawn('bun', [cliPath, 'verify'], { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'], detached: true });
  let output = '';
  child.stdout!.on('data', (chunk) => {
    output += chunk.toString();
  });
  const exited = new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', () => resolve());
  });
  try {
    await waitUntil(async () => {
      const log = await fs.readFile(logPath, 'utf8').catch(() => '');
      return log.includes('RAW_ERROR_BEFORE_FINISH');
    });
    await waitUntil(() => output.includes(`Full log: ${logPath}`));
    expect(output).not.toContain('RAW_BEFORE_FINISH');
    process.kill(-child.pid!, 'SIGKILL');
    await exited;
    const log = await fs.readFile(logPath, 'utf8');
    expect(log).toContain('RAW_BEFORE_FINISH');
    expect(log).toContain('RAW_ERROR_BEFORE_FINISH');
    expect(log).not.toContain('Verified in');
  } finally {
    await fs.writeFile(path.join(dir, 'release'), '');
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  }
}, 60_000);

it('preserves the previous log during dry-run and keeps standalone tests verbose', async () => {
  const dir = await createFixture();
  await fs.mkdir(path.join(dir, '.wb'));
  const logPath = path.join(dir, '.wb/verify-full.log');
  await fs.writeFile(logPath, 'PREVIOUS_RUN');
  const dryRun = await runCli(dir, ['verify', '--full', '--dry-run']);
  expect(dryRun.status, dryRun.stderr).toBe(0);
  expect(dryRun.stdout).toContain('nothing was executed');
  expect(await fs.readFile(logPath, 'utf8')).toBe('PREVIOUS_RUN');
  const result = await runCli(dir, ['test']);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('RAW_TEST_STDOUT');
}, 60_000);

it.each([0, 7])(
  'streams complete CI output without saving a log with exit code %i',
  async (exitCode) => {
    const dir = await createFixture();
    const logPath = path.join(dir, '.wb/test-ci.log');
    const dryRun = await runCli(dir, ['test-on-ci', '--dry-run']);
    expect(dryRun.status, dryRun.stderr).toBe(0);
    expect(dryRun.stdout).not.toContain('CI test summary: PASSED');
    expect(dryRun.stdout).not.toContain('Finished:');
    expect(dryRun.stdout).not.toContain('RAW_TEST_STDOUT');
    expect(await Bun.file(logPath).exists()).toBe(false);
    await fs.writeFile(
      path.join(dir, 'test/unit/example.test.ts'),
      `import fs from 'node:fs';
import { test } from 'bun:test';
test('large output', () => {
  fs.writeFileSync(1, 'CI_STDOUT_α');
  fs.writeFileSync(2, 'CI_STDERR_β🚀\\n'.repeat(20_000));
  fs.writeFileSync(1, '😀\\n' + 'CI_STDOUT_α😀\\n'.repeat(19_999));
  ${exitCode ? `process.exit(${exitCode});` : ''}
});`
    );
    const result = await runCli(dir, ['test-on-ci', '--silent']);
    expect(result.status, result.stderr).toBe(exitCode);
    expect(await Bun.file(logPath).exists()).toBe(false);
    expect(result.stdout.match(/CI_STDOUT_α😀/g)).toHaveLength(20_000);
    expect(result.stderr.match(/CI_STDERR_β🚀/g)).toHaveLength(20_000);
    expect(result.stdout).not.toContain('Full log:');
    expect(result.stdout).not.toContain('Started (log)');
    expect(result.stdout).toContain(`CI test summary: ${exitCode ? 'FAILED' : 'PASSED'}`);
    if (exitCode) {
      expect(result.stdout).toContain('Failed phase: verify-output-fixture / unit');
      expect(result.stdout).toContain(`Working directory: ${dir}`);
      expect(result.stdout).toContain('exit=7');
    }
  },
  60_000
);

it('streams both CI channels before completion and reports an E2E failure', async () => {
  const dir = await createFixture();
  await fs.mkdir(path.join(dir, 'test/e2e'));
  await fs.writeFile(
    path.join(dir, 'test/e2e/failure.test.ts'),
    `import { test } from 'bun:test';
test('failure after output', async () => {
  console.log('LIVE_STDOUT');
  console.error('LIVE_STDERR');
  while (!(await Bun.file('release').exists())) await Bun.sleep(10);
  process.exit(7);
}, 20_000);`
  );
  const child = spawn('node', [cliPath, 'test-on-ci', '--silent'], {
    cwd: dir,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 30_000,
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk.toString();
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  try {
    await waitUntil(() => stdout.includes('LIVE_STDOUT') && stderr.includes('LIVE_STDERR'));
    expect(child.exitCode).toBeNull();
    expect(await Bun.file(path.join(dir, '.wb/test-ci.log')).exists()).toBe(false);
  } finally {
    await fs.writeFile(path.join(dir, 'release'), '');
    await exited;
  }
  expect(await exited, stdout + stderr).toBe(7);
  expect(stdout).toContain('CI test summary: FAILED');
  expect(stdout).toContain('Failed phase: verify-output-fixture / e2e');
  expect(stdout).toContain('test/e2e/');
  const rerun = await runPrintedCommand(dir, stdout);
  expect(rerun.status, rerun.stdout + rerun.stderr).toBe(7);
  expect(rerun.stdout).toContain('LIVE_STDOUT');
  expect(rerun.stderr).toContain('LIVE_STDERR');
}, 60_000);

it('fails passing tests that exceed --max-minutes and names the slowest phases', async () => {
  const dir = await createFixture();
  const withinBudget = await runCli(dir, ['test-on-ci', '--max-minutes', '10']);
  expect(withinBudget.status, withinBudget.stdout + withinBudget.stderr).toBe(0);
  expect(withinBudget.stdout).not.toContain('Test time budget exceeded');
  await fs.writeFile(
    path.join(dir, 'test/unit/example.test.ts'),
    `import { test } from 'bun:test';
test('slow', async () => {
  await Bun.sleep(300);
});`
  );
  const overBudget = await runCli(dir, ['test-on-ci', '--max-minutes', '0.001']);
  expect(overBudget.status, overBudget.stdout + overBudget.stderr).toBe(1);
  expect(overBudget.stdout).toContain('CI test summary: FAILED');
  expect(overBudget.stdout).toContain('Test time budget exceeded');
  expect(overBudget.stdout).toMatch(/\dm\d\d\.\ds {2}verify-output-fixture \/ unit/);
}, 60_000);

it('runs the test/post hook after the tests of every package unless tests are selected', async () => {
  const dir = await createFixture({ 'test/post': 'echo POST_HOOK_STDOUT && exit 7' }, ['packages/*']);
  const packageDir = path.join(dir, 'packages/app');
  await fs.mkdir(path.join(packageDir, 'test/unit'), { recursive: true });
  await fs.writeFile(path.join(packageDir, 'package.json'), JSON.stringify({ name: 'app' }));
  await fs.writeFile(
    path.join(packageDir, 'test/unit/example.test.ts'),
    "import { test } from 'bun:test'; test('app', () => { console.log('PACKAGE_TEST_STDOUT'); });"
  );
  const ci = await runCli(dir, ['test-on-ci']);
  expect(ci.status, ci.stdout + ci.stderr).toBe(7);
  expect(ci.stdout).toContain('Failed phase: verify-output-fixture / post');
  expect(ci.stdout).toContain('PACKAGE_TEST_STDOUT');
  expect(ci.stdout.indexOf('PACKAGE_TEST_STDOUT')).toBeLessThan(ci.stdout.indexOf('POST_HOOK_STDOUT'));
  const all = await runCli(dir, ['test']);
  expect(all.status, all.stdout + all.stderr).toBe(7);
  expect(all.stdout).toContain('PACKAGE_TEST_STDOUT');
  expect(all.stdout.indexOf('PACKAGE_TEST_STDOUT')).toBeLessThan(all.stdout.indexOf('POST_HOOK_STDOUT'));
  const selected = await runCli(dir, ['test', 'test/unit/example.test.ts']);
  expect(selected.status, selected.stdout + selected.stderr).toBe(0);
  expect(selected.stdout).not.toContain('POST_HOOK_STDOUT');
}, 60_000);

it('skips the test/post hook on CI after a failed E2E phase', async () => {
  const dir = await createFixture({ 'test/post': 'echo POST_HOOK_STDOUT' });
  await fs.mkdir(path.join(dir, 'test/e2e'));
  await fs.writeFile(
    path.join(dir, 'test/e2e/failure.test.ts'),
    "import { test } from 'bun:test'; test('failure', () => { process.exit(7); });"
  );
  const result = await runCli(dir, ['test-on-ci']);
  expect(result.status, result.stdout + result.stderr).toBe(7);
  expect(result.stdout).toContain('Failed phase: verify-output-fixture / e2e');
  expect(result.stdout).not.toContain('POST_HOOK_STDOUT');
}, 60_000);

it('counts the test/post hook of a package without JavaScript tests toward --max-minutes', async () => {
  const dir = await createFixture({ 'test/post': 'sleep 0.3' });
  await fs.rm(path.join(dir, 'test'), { recursive: true });
  const result = await runCli(dir, ['test-on-ci', '--max-minutes', '0.001']);
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stdout).toContain('Test time budget exceeded');
  expect(result.stdout).toMatch(/\dm\d\d\.\ds {2}verify-output-fixture \/ post/);
}, 60_000);

it('provides a working rerun command for a test-layout failure', async () => {
  const dir = await createFixture();
  await fs.writeFile(path.join(dir, 'test/misplaced.test.ts'), '');
  const result = await runCli(dir, ['test-on-ci']);
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stdout).toContain('Failed phase: verify-output-fixture / test layout');
  const rerun = await runPrintedCommand(dir, result.stdout);
  expect(rerun.status, rerun.stdout + rerun.stderr).toBe(1);
  expect(rerun.stdout + rerun.stderr).toContain('misplaced.test.ts');
  expect(rerun.stdout).not.toContain('RAW_TEST_STDOUT');
}, 60_000);

it('preserves the derived Next.js environment in the printed rerun command', async () => {
  const dir = await createFixture();
  await fs.writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: 'next-env-fixture',
      packageManager: 'bun@1.4.2',
      dependencies: { next: '16.3.0' },
    })
  );
  await fs.writeFile(
    path.join(dir, 'test/unit/example.test.ts'),
    `import { test, expect } from 'bun:test';
test('environment-dependent failure', () => {
  expect(process.env.NEXT_PUBLIC_WB_ENV, 'derived-env').not.toBe('test');
});`
  );
  const result = await runCli(dir, ['test-on-ci']);
  expect(result.status, result.stdout + result.stderr).toBe(1);
  const rerun = await runPrintedCommand(dir, result.stdout);
  expect(rerun.status, rerun.stdout + rerun.stderr).toBe(1);
  expect(rerun.stdout + rerun.stderr).toContain('derived-env');
}, 60_000);

it('reloads package-local mise variables when executing the printed rerun', async () => {
  const dir = await createFixture();
  await fs.writeFile(path.join(dir, 'mise.toml'), '[env]\nCI_RERUN_FIXTURE = "from-mise"\n');
  await fs.writeFile(
    path.join(dir, 'test/unit/example.test.ts'),
    `import { test, expect } from 'bun:test';
test('mise-dependent failure', () => {
  expect(process.env.CI_RERUN_FIXTURE, 'mise-env').not.toBe('from-mise');
});`
  );
  const runtimeDir = path.join(dir, '.runtime');
  await fs.mkdir(runtimeDir);
  const node = await spawnAsync('node', ['-p', 'process.execPath'], {});
  expect(node.status, node.stderr).toBe(0);
  await fs.symlink(node.stdout.trim(), path.join(runtimeDir, 'node'));
  await fs.symlink(process.execPath, path.join(runtimeDir, 'bun'));
  await fs.symlink(await fs.realpath(Bun.which('mise')!), path.join(runtimeDir, 'mise'));
  const { CI_RERUN_FIXTURE: _fixtureValue, ...baseEnv } = process.env;
  const env = { ...baseEnv, MISE_TRUSTED_CONFIG_PATHS: dir, PATH: `${runtimeDir}:/usr/bin:/bin` };
  const result = await runCli(dir, ['test-on-ci'], env);
  expect(result.status, result.stdout + result.stderr).toBe(1);
  const rerun = await runPrintedCommand(dir, result.stdout, env);
  expect(rerun.status, rerun.stdout + rerun.stderr).toBe(1);
  expect(rerun.stdout + rerun.stderr).toContain('mise-env');
}, 60_000);

it('preserves stdin EOF for CI E2E commands while streaming output', async () => {
  const dir = await createFixture();
  await fs.mkdir(path.join(dir, 'test/e2e'));
  await fs.writeFile(
    path.join(dir, 'test/e2e/input.test.ts'),
    `import fs from 'node:fs';
import { test, expect } from 'bun:test';
test('stdin', () => {
  expect(fs.readFileSync(0).length).toBe(0);
  console.log('E2E_STDIN_CLOSED');
});`
  );
  const result = await runCli(dir, ['test-on-ci']);
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout).toContain('E2E_STDIN_CLOSED');
  expect(await Bun.file(path.join(dir, '.wb/test-ci.log')).exists()).toBe(false);
}, 60_000);

it.each([0, 7])(
  'runs CI without writing logs under a file-size limit with exit code %i',
  async (exitCode) => {
    const dir = await createFixture();
    await fs.writeFile(
      path.join(dir, 'test/unit/example.test.ts'),
      `import fs from 'node:fs';
import { test } from 'bun:test';
test('output', () => {
  fs.writeFileSync(1, 'DISK_LIMIT_OUTPUT\\n'.repeat(20_000));
  ${exitCode ? `process.exit(${exitCode});` : ''}
});`
    );
    const result = await spawnAsync(
      'bash',
      ['-c', 'trap \'\' XFSZ; ulimit -f 1; exec node "$1" test-on-ci', 'bash', cliPath],
      {
        cwd: dir,
        timeout: 30_000,
      }
    );
    expect(result.status, result.stderr).toBe(exitCode);
    expect(result.stdout.split('DISK_LIMIT_OUTPUT')).toHaveLength(20_001);
    expect(result.stdout).not.toContain('Log incomplete:');
    expect(await Bun.file(path.join(dir, '.wb/test-ci.log')).exists()).toBe(false);
  },
  60_000
);

it('streams failing verification output when its log is full', async () => {
  const dir = await createFixture();
  await fs.writeFile(path.join(dir, 'generate.ts'), "process.stdout.write('FILL_LOG'.repeat(8192));");
  await fs.writeFile(
    path.join(dir, 'test/unit/example.test.ts'),
    "import { test, expect } from 'bun:test'; test('failure', () => { expect(false, 'ASSERTION_AFTER_LOG_FAILURE').toBe(true); });"
  );
  const result = await spawnAsync(
    'bash',
    ['-c', 'trap \'\' XFSZ; ulimit -f 1; exec node "$1" verify --full', 'bash', cliPath],
    {
      cwd: dir,
      timeout: 30_000,
    }
  );
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stdout + result.stderr).toContain('ASSERTION_AFTER_LOG_FAILURE');
  expect(result.stdout).toContain('Log incomplete:');
}, 60_000);

it('streams CI output larger than the wrapper heap without retaining it in memory', async () => {
  const dir = await createFixture();
  await fs.mkdir(path.join(dir, 'test/e2e'));
  await fs.writeFile(
    path.join(dir, 'test/e2e/large.test.ts'),
    `import fs from 'node:fs';
import { test } from 'bun:test';
test('large stream', () => {
  const chunk = 'x'.repeat(1024 * 1024);
  for (let i = 0; i < 160; i++) fs.writeFileSync(1, chunk);
}, 30_000);`
  );
  const child = spawn('node', ['--max-old-space-size=96', cliPath, 'test-on-ci'], {
    cwd: dir,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 30_000,
  });
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  let bytes = 0;
  for await (const chunk of child.stdout) {
    bytes += (chunk as Buffer).length;
    await setImmediate();
  }
  expect(await exited, stderr).toBe(0);
  expect(bytes).toBeGreaterThanOrEqual(160 * 1024 * 1024);
  expect(await Bun.file(path.join(dir, '.wb/test-ci.log')).exists()).toBe(false);
}, 60_000);

async function createFixture(scripts: Record<string, string> = {}, workspaces?: string[]): Promise<string> {
  // Project.rootDirPath treats a package two levels up as the workspace root. Inheriting
  // wb's lint config would subject Bun's config loader to the log test's file-size limit.
  const tmp = path.resolve('.tmp', 'verify-output');
  await fs.mkdir(tmp, { recursive: true });
  const dir = await fs.mkdtemp(path.join(tmp, 'fixture-'));
  fixturePaths.push(dir);
  // A repository of its own: this repository ignores `.tmp/`, which would hide the fixture's decks.
  await spawnAsync('git', ['init', '--quiet'], { cwd: dir });
  await fs.writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: 'verify-output-fixture',
      packageManager: 'bun@1.4.2',
      scripts: { 'gen-code': 'bun generate.ts', ...scripts },
      workspaces,
    })
  );
  await fs.writeFile(
    path.join(dir, 'generate.ts'),
    "console.log('RAW_GENERATOR_STDOUT'); console.error('RAW_GENERATOR_STDERR');"
  );
  await fs.mkdir(path.join(dir, 'test/unit'), { recursive: true });
  await fs.writeFile(
    path.join(dir, 'test/unit/example.test.ts'),
    "import { test, expect } from 'bun:test'; test('example', () => { console.log('RAW_TEST_STDOUT'); expect(1).toBe(1); });"
  );
  return dir;
}

async function runCli(dir: string, args: string[], env = process.env): Promise<SpawnAsyncReturns> {
  return await spawnAsync('node', [cliPath, ...args], {
    cwd: dir,
    env,
    timeout: 30_000,
  });
}

async function waitUntil(condition: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for the condition.');
    await Bun.sleep(50);
  }
}

async function runPrintedCommand(dir: string, stdout: string, env = process.env): Promise<SpawnAsyncReturns> {
  const command = stdout
    .split('\n')
    .find((line) => line.startsWith('Rerun: '))
    ?.slice('Rerun: '.length);
  expect(command).toBeDefined();
  return await spawnAsync('sh', ['-c', command!], { cwd: dir, env, timeout: 30_000 });
}
