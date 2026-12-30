import { afterEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { parse } from '@willbooster/args';

import { retryCommand } from '../../src/commands/retry.js';
import { runCommand } from '../../src/commands/run.js';
import {
  buildPlaywrightArgsForE2E,
  getDefaultUnitTargets,
  resolveTestExecutionTargets,
  testCommand,
  type TestCommandArgv,
  withDefaultTestCascadeEnv,
} from '../../src/commands/test.js';

describe('buildPlaywrightArgsForE2E', () => {
  it('uses the default e2e directory when no explicit target is provided', () => {
    expect(buildPlaywrightArgsForE2E([])).toEqual(['test', 'test/e2e/']);
  });

  it('omits explicit e2e targets because they are provided separately to the command builder', () => {
    expect(buildPlaywrightArgsForE2E(['test/e2e/phaserAssetLoading.spec.ts'])).toEqual(['test']);
  });

  it('appends wb-managed mode flags after forwarded playwright flags', () => {
    expect(buildPlaywrightArgsForE2E([], [], ['--headed'])).toEqual(['test', 'test/e2e/', '--headed']);
  });

  it('skips the default e2e directory when forwarded args already include explicit playwright targets', () => {
    expect(buildPlaywrightArgsForE2E([], ['test/e2e/phaserAssetLoading.spec.ts'])).toEqual(['test']);
  });
});

describe('command-specific -- parsing', () => {
  it('separates the arguments that wb test forwards', () => {
    const { args, rest } = parse(testCommand, ['test/e2e/', '--', '--grep', 'uploaded image asset']);

    expect(args.targets).toEqual(['test/e2e/']);
    expect(rest).toEqual(['--grep', 'uploaded image asset']);
  });

  it('takes everything after -- as the command of wb retry', () => {
    const { args } = parse(retryCommand, ['-r', '2', '--', 'docker', 'build', '-t', 'img', '.']);

    expect(args.command).toEqual(['docker', 'build', '-t', 'img', '.']);
  });

  it('leaves every argument after the script of wb run to the script', () => {
    const { args } = parse(runCommand, ['-d', 'script.ts', '-v', '--dry-run', '--', '--help']);

    expect(args.args).toEqual(['script.ts', '-v', '--dry-run', '--', '--help']);
  });
});

describe('resolveTestExecutionTargets', () => {
  it('runs only e2e tests when playwright args are forwarded without positional targets', () => {
    expect(resolveTestExecutionTargets([], ['--grep', 'uploaded image asset'])).toEqual({
      shouldRunUnit: false,
      shouldRunE2e: true,
    });
  });

  it('still runs unit tests when unit targets are explicitly requested', () => {
    expect(resolveTestExecutionTargets(['test/unit/example.test.ts'], ['--grep', 'uploaded image asset'])).toEqual({
      shouldRunUnit: true,
      shouldRunE2e: true,
    });
  });

  // test/debug/ never runs by default, so an explicit debug target must reach the unit-test runner.
  it('runs the unit-test runner when a debug target is requested', () => {
    expect(resolveTestExecutionTargets(['test/debug/example.test.ts'])).toEqual({
      shouldRunUnit: true,
      shouldRunE2e: false,
    });
  });

  // The e2e classification must match the test/e2e path segment, not the '/e2e' substring.
  it('treats a unit target whose file name starts with e2e as a unit target', () => {
    expect(resolveTestExecutionTargets(['test/unit/e2eConfig.test.ts'])).toEqual({
      shouldRunUnit: true,
      shouldRunE2e: false,
    });
    expect(resolveTestExecutionTargets(['test/e2e/example.spec.ts'])).toEqual({
      shouldRunUnit: false,
      shouldRunE2e: true,
    });
  });
});

const dirPaths: string[] = [];

afterEach(async () => {
  await Promise.all(dirPaths.splice(0).map((dirPath) => fs.rm(dirPath, { force: true, recursive: true })));
});

async function createProjectDir(subDirNames: string[], fileNames: string[] = []): Promise<string> {
  const dirPath = await fs.mkdtemp(path.join(os.tmpdir(), 'wb-test-layout-'));
  dirPaths.push(dirPath);
  for (const subDirName of subDirNames) {
    await fs.mkdir(path.join(dirPath, subDirName), { recursive: true });
  }
  for (const fileName of fileNames) {
    await fs.mkdir(path.dirname(path.join(dirPath, fileName)), { recursive: true });
    await fs.writeFile(path.join(dirPath, fileName), '');
  }
  return dirPath;
}

describe('getDefaultUnitTargets', () => {
  it('targets test/unit/ when it exists', async () => {
    const dirPath = await createProjectDir(['test/unit']);
    expect(getDefaultUnitTargets({ dirPath })).toEqual(['./test/unit/']);
  });

  it('runs nothing without test/unit', async () => {
    const dirPath = await createProjectDir(['test/e2e']);
    expect(getDefaultUnitTargets({ dirPath })).toBe(false);
  });
});

describe('withDefaultTestCascadeEnv', () => {
  it('uses test cascade by default', () => {
    expect(withDefaultTestCascadeEnv({} as TestCommandArgv)).toMatchObject({
      cascadeEnv: 'test',
    });
  });

  // Explicit env flags keep their cascade selection, but the command-level WB_ENV default
  // must still make the spawned tests run as `test` when nothing defines WB_ENV.
  it('keeps explicit cascade env and adds the command default', () => {
    expect(withDefaultTestCascadeEnv({ cascadeEnv: 'staging' } as TestCommandArgv)).toEqual<unknown>({
      cascadeEnv: 'staging',
      commandDefaultWbEnv: 'test',
    });
  });

  it('keeps disabled auto cascade env and adds the command default', () => {
    expect(withDefaultTestCascadeEnv({ autoCascadeEnv: false } as TestCommandArgv)).toEqual<unknown>({
      autoCascadeEnv: false,
      commandDefaultWbEnv: 'test',
    });
  });
});
