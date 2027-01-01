import { afterEach, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout } from 'bun:test';
import childProcess from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { spawnAsync } from '@willbooster/shared-lib-node/src';

import { buildWb } from '../helpers/build.js';

const binIndexPath = fileURLToPath(new URL('../../bin/index.js', import.meta.url));
const sourceIndexPath = fileURLToPath(new URL('../../src/index.ts', import.meta.url));
const nodePath = Bun.which('node');
if (!nodePath) throw new Error('node must be on PATH.');

beforeAll(buildWb, 120_000);
// Every test runs the CLI in child processes.
setDefaultTimeout(30_000);

const isFnoxAvailable = Bun.which('fnox') !== null;

it('runs the canonical Bun command without a Node executable on PATH', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wb-bun-entry-'));
  try {
    const binDir = path.join(dir, 'node_modules', '.bin');
    await fs.mkdir(binDir, { recursive: true });
    await fs.writeFile(path.join(dir, 'package.json'), '{"private":true}');
    await fs.symlink(binIndexPath, path.join(binDir, 'wb'));
    await fs.symlink(process.execPath, path.join(binDir, 'bun'));
    const result = await spawnAsync(process.execPath, ['wb', '--version'], {
      cwd: dir,
      env: { PATH: binDir, WB_GC_CHECKED: '1' },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/u);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe.each(['node', 'bun'])('%s: bin/index.js dotenv fast path', (runtime) => {
  const runtimePath = Bun.which(runtime);
  if (!runtimePath) throw new Error(`${runtime} must be on PATH.`);
  let projectDirPath: string;

  beforeEach(async () => {
    projectDirPath = await fs.mkdtemp(path.join(os.tmpdir(), 'wb-bin-dotenv-test-'));
  });

  afterEach(async () => {
    await fs.rm(projectDirPath, { force: true, recursive: true });
  });

  it('resolves bare binary names from node_modules/.bin after stripping the yarn environment', async () => {
    // The released `wb dotenv` routes through bin/dotenv.js (not dist), so this must be
    // exercised through bin/index.js: helper unit tests cannot catch drift between the
    // TypeScript implementation and this startup fast path.
    await fs.mkdir(path.join(projectDirPath, '.git'), { recursive: true });
    const binDirPath = path.join(projectDirPath, 'node_modules', '.bin');
    await fs.mkdir(binDirPath, { recursive: true });
    const probePath = path.join(binDirPath, 'review-probe');
    await fs.writeFile(probePath, '#!/bin/sh\necho probe-ok\n', { mode: 0o755 });

    const result = await spawnAsync(runtimePath, [binIndexPath, 'dotenv', '--', 'review-probe'], {
      cwd: projectDirPath,
      // A yarn-like environment: the temporary bin folder is the only PATH entry yarn adds,
      // and wb dotenv strips it before spawning.
      env: { PATH: '/usr/bin:/bin', BERRY_BIN_FOLDER: '/tmp/xfs-fake' },
    });
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe('probe-ok\n');
    expect(result.status).toBe(0);
  });

  it('parses options before the command and leaves those after it to the command', async () => {
    const options = { cwd: projectDirPath, env: { ...process.env, WB_GC_CHECKED: '1' } };
    const wbDotenv = [binIndexPath, 'dotenv'];
    const help = await spawnAsync(runtimePath, [...wbDotenv, '--help'], options);
    expect(help.status, help.stderr).toBe(0);
    expect(help.stdout).toContain('Usage: wb dotenv');
    const direct = await spawnAsync(runtimePath, [...wbDotenv, 'echo', '--help', '-v'], options);
    expect(direct.stdout.trim(), direct.stderr).toBe('--help -v');
    const unknown = await spawnAsync(runtimePath, [...wbDotenv, '--bogus', '--', 'echo', 'executed'], options);
    expect(unknown.status).toBe(1);
    expect(unknown.stdout).not.toContain('executed');
    for (const args of [
      ['missing-command', '--token', 'FAKE'],
      ['--', 'missing-command', '--token', 'FAKE'],
    ]) {
      const missing = await spawnAsync(runtimePath, [...wbDotenv, ...args], options);
      expect(missing.status).toBe(1);
      expect(missing.stderr).toContain('missing-command');
      expect(missing.stderr).not.toContain('FAKE');
    }
    const dryRun = await spawnAsync(runtimePath, [...wbDotenv, '-d', '--', 'touch', 'executed'], options);
    expect(dryRun.stdout.trim(), dryRun.stderr).toBe('Would run: touch executed');
    expect(await fs.exists(path.join(projectDirPath, 'executed'))).toBe(false);
  });

  it.if(isFnoxAvailable)('loads the profile an option selects and labels the child with it', async () => {
    await fs.mkdir(path.join(projectDirPath, '.git'), { recursive: true });
    await fs.writeFile(
      path.join(projectDirPath, 'fnox.toml'),
      '[secrets]\nCOLOR = { default = "base" }\n\n[profiles.development.secrets]\nCOLOR = { default = "development" }\n\n[profiles.staging.secrets]\nCOLOR = { default = "staging" }\nWB_ENV = { default = "staging" }\n'
    );
    const run = (option: string, env: NodeJS.ProcessEnv): ReturnType<typeof spawnAsync> =>
      spawnAsync(
        runtimePath,
        [binIndexPath, 'dotenv', option, '--', 'sh', '-c', 'echo "$COLOR" "$WB_ENV" "$FNOX_PROFILE"'],
        {
          cwd: projectDirPath,
          env: { PATH: process.env.PATH, HOME: process.env.HOME, WB_GC_CHECKED: '1', ...env },
        }
      );
    const selected = await run('--cascade-env=staging', { FNOX_PROFILE: 'development' });
    expect(selected.stdout, selected.stderr).toBe('staging staging staging\n');
    const byNodeEnv = await run('--cascade-node-env', { FNOX_PROFILE: 'staging', NODE_ENV: 'development' });
    expect(byNodeEnv.stdout, byNodeEnv.stderr).toBe('development development development\n');
    const base = await run('--no-auto-cascade-env', { FNOX_PROFILE: 'staging' });
    expect(base.stdout, base.stderr).toBe('base  \n');
    const conflicting = await run('--cascade-env=staging', { WB_ENV: 'production' });
    expect(conflicting.status).toBe(1);
    expect(conflicting.stdout).toBe('');
  });

  it('does not rewrite dotenv child arguments containing run', async () => {
    const result = await spawnAsync(
      runtimePath,
      [binIndexPath, 'dotenv', '--', 'node', '-e', 'console.log(process.argv.slice(1).join(","))', 'run', 'first'],
      {
        cwd: projectDirPath,
        env: { PATH: process.env.PATH },
      }
    );
    expect(result.stdout).toBe('run,first\n');
    expect(result.status).toBe(0);
  });

  it.if(isFnoxAvailable)('loads fnox-provided environment variables', async () => {
    // The released `wb dotenv` routes through bin/dotenv.js (not dist), so fnox loading must be
    // exercised through bin/index.js to catch drift from the TypeScript implementation.
    await fs.mkdir(path.join(projectDirPath, '.git'), { recursive: true });
    await fs.writeFile(
      path.join(projectDirPath, 'fnox.toml'),
      '[secrets]\nENV = { default = "fnox-value" }\nFNOX_ONLY = { default = "fnox-only" }\n\n[profiles.development]\n'
    );

    const result = await spawnAsync(
      runtimePath,
      [binIndexPath, 'dotenv', '--', 'sh', '-c', 'echo "$ENV" "$FNOX_ONLY"'],
      {
        cwd: projectDirPath,
        env: { PATH: process.env.PATH },
      }
    );
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe('fnox-value fnox-only\n');
    expect(result.status).toBe(0);
  });

  it.if(isFnoxAvailable)('loads only the resolvable values under WB_ALLOW_MISSING_SECRETS', async () => {
    const fixturePath = fileURLToPath(
      new URL('../../../shared-lib-node/test/fixtures/app-fnox-undecryptable/fnox.toml', import.meta.url)
    );
    await fs.mkdir(path.join(projectDirPath, '.git'), { recursive: true });
    const fixture = await fs.readFile(fixturePath, 'utf8');
    await fs.writeFile(path.join(projectDirPath, 'fnox.toml'), `${fixture}\n[profiles.production]\n`);
    const keylessConfigDirPath = path.join(projectDirPath, 'keyless');
    await fs.mkdir(keylessConfigDirPath);
    const run = (env: NodeJS.ProcessEnv): ReturnType<typeof spawnAsync> =>
      spawnAsync(
        runtimePath,
        [binIndexPath, 'dotenv', '--', 'sh', '-c', 'echo "${PUB_ONLY-unset}" "${SECRET-unset}"'],
        {
          cwd: projectDirPath,
          env: {
            PATH: process.env.PATH,
            HOME: projectDirPath,
            FNOX_CONFIG_DIR: keylessConfigDirPath,
            WB_GC_CHECKED: '1',
            ...env,
          },
        }
      );
    const strict = await run({});
    expect(strict.stdout, strict.stderr).toBe('unset unset\n');
    const lenient = await run({ WB_ALLOW_MISSING_SECRETS: '1' });
    expect(lenient.stdout, lenient.stderr).toBe('public-value unset\n');
    expect(lenient.stderr).toContain("Error resolving secret 'SECRET'");
    for (const profile of ['production', 'development,production']) {
      const deployed = await run({ WB_ALLOW_MISSING_SECRETS: '1', FNOX_PROFILE: profile });
      expect(deployed.stdout, deployed.stderr).toBe('unset unset\n');
      expect(deployed.stderr).toContain('Failed to read fnox secrets');
    }
  });

  it.if(isFnoxAvailable)('loads development-profile fnox secrets when WB_ENV is unset', async () => {
    // An unset WB_ENV must select the development profile (like wb's main loader), not the base
    // `[secrets]` table alone: a repo keeping dev-only secrets in `[profiles.development.secrets]`
    // would otherwise silently miss them.
    await fs.mkdir(path.join(projectDirPath, '.git'), { recursive: true });
    await fs.writeFile(
      path.join(projectDirPath, 'fnox.toml'),
      '[secrets]\nBASE_ONLY = { default = "base-value" }\n\n[profiles.development.secrets]\nDEV_ONLY = { default = "dev-value" }\n'
    );

    const result = await spawnAsync(
      runtimePath,
      [binIndexPath, 'dotenv', '--', 'sh', '-c', 'echo "$BASE_ONLY" "$DEV_ONLY"'],
      {
        cwd: projectDirPath,
        // A clean env (only PATH) leaves WB_ENV and NODE_ENV unset, so the cascade defaults to development.
        env: { PATH: process.env.PATH },
      }
    );
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe('base-value dev-value\n');
    expect(result.status).toBe(0);
  });

  it.if(isFnoxAvailable)('honors an explicit FNOX_PROFILE when WB_ENV is unset', async () => {
    // Defaulting to development must not override an explicitly selected FNOX_PROFILE: fnox honors it,
    // so `wb dotenv` without WB_ENV must too (the profile still folds into the `--profile` it passes).
    await fs.mkdir(path.join(projectDirPath, '.git'), { recursive: true });
    await fs.writeFile(
      path.join(projectDirPath, 'fnox.toml'),
      '[secrets]\nSELECTED = { default = "base" }\n\n[profiles.development.secrets]\nSELECTED = { default = "development" }\n\n[profiles.test.secrets]\nSELECTED = { default = "test" }\n'
    );

    const result = await spawnAsync(runtimePath, [binIndexPath, 'dotenv', '--', 'sh', '-c', 'echo "$SELECTED"'], {
      cwd: projectDirPath,
      env: { PATH: process.env.PATH, FNOX_PROFILE: 'test' },
    });
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe('test\n');
    expect(result.status).toBe(0);
  });

  it.if(isFnoxAvailable)('loads TZ from fnox unless the environment sets it', async () => {
    await fs.mkdir(path.join(projectDirPath, '.git'), { recursive: true });
    await fs.writeFile(path.join(projectDirPath, 'package.json'), '{}');
    await fs.writeFile(
      path.join(projectDirPath, 'fnox.toml'),
      '[secrets]\nTZ = { default = "Asia/Tokyo" }\n\n[profiles.development]\n'
    );
    await fs.writeFile(path.join(projectDirPath, 'probe.js'), "console.log('TZ:' + process.env.TZ);\n");

    for (const args of [
      ['dotenv', '--', 'node', 'probe.js'],
      // An option before the command leaves the startup fast path.
      ['dotenv', '--verbose', '--', 'node', 'probe.js'],
      ['run', 'probe.js'],
    ]) {
      for (const [env, expected] of [
        [{}, 'Asia/Tokyo'],
        [{ TZ: 'America/New_York' }, 'America/New_York'],
      ] as const) {
        const result = await spawnAsync(runtimePath, [binIndexPath, ...args], {
          cwd: projectDirPath,
          env: {
            PATH: process.env.PATH,
            HOME: process.env.HOME,
            FNOX_CONFIG_DIR: projectDirPath,
            WB_GC_CHECKED: '1',
            ...env,
          },
        });
        expect(result.stdout, result.stderr).toContain(`TZ:${expected}\n`);
      }
    }
  });

  it.if(isFnoxAvailable)('exits without running the command when the selected profile is not declared', async () => {
    await fs.mkdir(path.join(projectDirPath, '.git'), { recursive: true });
    await fs.writeFile(path.join(projectDirPath, 'package.json'), '{}');
    await fs.writeFile(path.join(projectDirPath, 'fnox.toml'), '[secrets]\nCOLOR = { default = "base" }\n');
    await fs.writeFile(path.join(projectDirPath, 'probe.js'), "console.log('executed');\n");

    for (const args of [
      ['dotenv', '--', 'echo', 'executed'],
      // An option before the command leaves the startup fast path.
      ['dotenv', '--verbose', '--', 'echo', 'executed'],
      ['run', 'probe.js'],
    ]) {
      const result = await spawnAsync(runtimePath, [binIndexPath, ...args], {
        cwd: projectDirPath,
        // The user's global fnox configuration may declare the profile.
        env: { PATH: process.env.PATH, HOME: process.env.HOME, FNOX_CONFIG_DIR: projectDirPath, WB_GC_CHECKED: '1' },
      });
      expect(result.stderr).toContain("Profile 'development' not found");
      expect(result.stderr).not.toContain('    at ');
      expect(result.stdout).not.toContain('executed');
      expect(result.status).toBe(1);
    }
  });

  it.if(isFnoxAvailable)('overrides an inherited value with a profile key repeating the base value', async () => {
    // The forced mode must win over the parent shell for every key the profile itself declares,
    // including one whose value coincides with the base value
    // (https://github.com/WillBooster/shared/issues/1080).
    await fs.mkdir(path.join(projectDirPath, '.git'), { recursive: true });
    await fs.writeFile(
      path.join(projectDirPath, 'fnox.toml'),
      '[secrets]\nPORT = { default = "3000" }\n\n[profiles.test.secrets]\nPORT = { default = "3000" }\n'
    );

    const result = await spawnAsync(runtimePath, [binIndexPath, 'dotenv', '--', 'sh', '-c', 'echo "$PORT"'], {
      cwd: projectDirPath,
      env: { PATH: process.env.PATH, WB_ENV: 'test', PORT: '9999' },
    });
    expect(result.stdout).toBe('3000\n');
    expect(result.status).toBe(0);
  });

  it.if(isFnoxAvailable)('overrides an inherited value derived from a profile-overridden key', async () => {
    // DATABASE_URL is declared only in the base table, so it is absent from the profile's own
    // declarations, yet the profile's DB_HOST makes its exported value profile-specific: the value
    // comparison must keep covering that shape (https://github.com/WillBooster/shared/issues/930).
    await fs.mkdir(path.join(projectDirPath, '.git'), { recursive: true });
    await fs.writeFile(
      path.join(projectDirPath, 'fnox.toml'),
      '[secrets]\nDB_HOST = { default = "localhost" }\nDATABASE_URL = { default = "postgres://${DB_HOST}/app" }\n\n[profiles.test.secrets]\nDB_HOST = { default = "test-db" }\n'
    );

    const result = await spawnAsync(runtimePath, [binIndexPath, 'dotenv', '--', 'sh', '-c', 'echo "$DATABASE_URL"'], {
      cwd: projectDirPath,
      env: { PATH: process.env.PATH, WB_ENV: 'test', DATABASE_URL: 'postgres://localhost/dev' },
    });
    expect(result.stdout).toBe('postgres://test-db/app\n');
    expect(result.status).toBe(0);
  });

  it.if(isFnoxAvailable)('warns when a profile default references a base secret', async () => {
    // Such a reference is forbidden (docs/expected-repository-rules.md) because it makes the
    // profile-only export fail, leaving only the value comparison: a profile value equal to the
    // base value silently stops overriding, so the lost precision must be reported.
    await fs.mkdir(path.join(projectDirPath, '.git'), { recursive: true });
    await fs.writeFile(
      path.join(projectDirPath, 'fnox.toml'),
      '[secrets]\nHOST = { default = "example.com" }\nPORT = { default = "3000" }\n\n[profiles.test.secrets]\nPORT = { default = "6002" }\nURL = { default = "https://${HOST}/x" }\n'
    );

    const result = await spawnAsync(runtimePath, [binIndexPath, 'dotenv', '--', 'sh', '-c', 'echo "$PORT"'], {
      cwd: projectDirPath,
      env: { PATH: process.env.PATH, WB_ENV: 'test', PORT: '9999' },
    });
    expect(result.stderr).toContain('[profiles.test.secrets]');
    // The value comparison still overrides PORT, whose profile value differs from the base one.
    expect(result.stdout).toBe('6002\n');
    expect(result.status).toBe(0);
  });

  it.if(isFnoxAvailable)(
    'rejects an env source whose WB_ENV disagrees with the default development cascade',
    async () => {
      // The development profile is selected even when WB_ENV is unset (the cascade defaults to
      // development); a WB_ENV the fnox sources define that disagrees with that cascade would run the
      // child labeled one environment while carrying another's secrets, so it must fail fast
      // (matching the forced-mode mismatch guard).
      await fs.mkdir(path.join(projectDirPath, '.git'), { recursive: true });
      await fs.writeFile(
        path.join(projectDirPath, 'fnox.toml'),
        '[secrets]\nWB_ENV = { default = "production" }\n\n[profiles.development]\n'
      );

      const result = await spawnAsync(runtimePath, [binIndexPath, 'dotenv', '--', 'sh', '-c', 'echo should-not-run'], {
        cwd: projectDirPath,
        env: { PATH: process.env.PATH },
      });
      expect(result.stdout).not.toContain('should-not-run');
      expect(result.stderr).toContain('WB_ENV resolves to "production"');
      expect(result.status).toBe(1);
    }
  );

  it.if(isFnoxAvailable)('allows a non-standard profile (NODE_ENV=qa) to carry a standard WB_ENV', async () => {
    // `NODE_ENV=qa` selects the `qa` fnox profile while WB_ENV stays a standard mode — a supported
    // selection the mismatch guard must not reject (it enforces only standard cascades, like the
    // main loader).
    await fs.mkdir(path.join(projectDirPath, '.git'), { recursive: true });
    await fs.writeFile(
      path.join(projectDirPath, 'fnox.toml'),
      '[profiles.qa.secrets]\nWB_ENV = { default = "development" }\nSELECTED = { default = "qa-profile" }\n'
    );

    const result = await spawnAsync(
      runtimePath,
      [binIndexPath, 'dotenv', '--', 'sh', '-c', 'echo "$WB_ENV" "$SELECTED"'],
      {
        cwd: projectDirPath,
        env: { PATH: process.env.PATH, NODE_ENV: 'qa' },
      }
    );
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe('development qa-profile\n');
    expect(result.status).toBe(0);
  });

  it("restores yarn's temporary bin folder for Plug'n'Play projects without node_modules", async () => {
    // PnP installs create no node_modules/.bin, so the (otherwise stripped) BERRY_BIN_FOLDER
    // is the only source of dependency executables and must be restored.
    await fs.mkdir(path.join(projectDirPath, '.git'), { recursive: true });
    const berryBinDirPath = path.join(projectDirPath, 'berry-bin');
    await fs.mkdir(berryBinDirPath, { recursive: true });
    await fs.writeFile(path.join(berryBinDirPath, 'review-probe'), '#!/bin/sh\necho pnp-ok\n', { mode: 0o755 });

    const result = await spawnAsync(runtimePath, [binIndexPath, 'dotenv', '--', 'review-probe'], {
      cwd: projectDirPath,
      env: { PATH: `${berryBinDirPath}:/usr/bin:/bin`, BERRY_BIN_FOLDER: berryBinDirPath },
    });
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe('pnp-ok\n');
    expect(result.status).toBe(0);
  });
});

describe.each(['node', 'bun'])('%s: bin/index.js run command', (runtime) => {
  const runtimePath = Bun.which(runtime);
  if (!runtimePath) throw new Error(`${runtime} must be on PATH.`);
  let projectDirPath: string;

  beforeEach(async () => {
    projectDirPath = await fs.mkdtemp(path.join(os.tmpdir(), 'wb-bin-run-test-'));
    await fs.mkdir(path.join(projectDirPath, '.git'));
  });

  afterEach(async () => {
    await fs.rm(projectDirPath, { force: true, recursive: true });
  });

  it.if(isFnoxAvailable)('runs TypeScript with Node and forwards environment variables and arguments', async () => {
    await fs.writeFile(
      path.join(projectDirPath, 'fnox.toml'),
      '[secrets]\nLOADED_BY_WB = { default = "from-fnox" }\n\n[profiles.development]\n'
    );
    await fs.writeFile(
      path.join(projectDirPath, 'probe.ts'),
      "const value: string = `${process.env.LOADED_BY_WB}:${process.argv.slice(2).join(',')}`;\nconsole.log(value);\n"
    );

    const result = await spawnAsync(
      runtimePath,
      [binIndexPath, 'run', '--quiet-env', 'probe.ts', 'first', '--', '--second'],
      {
        cwd: projectDirPath,
        env: { PATH: process.env.PATH },
      }
    );
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe('from-fnox:first,--,--second\n');
    expect(result.status).toBe(0);
  });

  it('distinguishes a global option value named like a command from the run command', async () => {
    await fs.writeFile(path.join(projectDirPath, 'probe.js'), "console.log('executed');\n");

    const result = await spawnAsync(
      runtimePath,
      // "test" is both a wb command name and a standard mode: the option must consume it as its
      // value, leaving the following "run" as the command.
      [binIndexPath, '--working-dir', projectDirPath, '--quiet-env', '--cascade-env', 'test', 'run', 'probe.js'],
      {
        env: { PATH: process.env.PATH },
      }
    );
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe('executed\n');
    expect(result.status).toBe(0);
  });

  it.if(isFnoxAvailable)('enforces the project environment contract on the default path', async () => {
    await fs.writeFile(path.join(projectDirPath, 'package.json'), '{}');
    await fs.writeFile(
      path.join(projectDirPath, 'fnox.toml'),
      '[secrets]\nLOADED_BY_WB = { default = "value" }\n\n[profiles.development]\n'
    );
    await fs.writeFile(path.join(projectDirPath, 'probe.js'), "console.log('executed');\n");

    const result = await spawnAsync(runtimePath, [binIndexPath, 'run', 'probe.js'], {
      cwd: projectDirPath,
      env: { PATH: process.env.PATH, CI: 'true' },
    });
    expect(result.stdout).not.toContain('executed');
    expect(result.stderr).toContain('WB_ENV is not exported on CI');
    expect(result.status).toBe(1);
  });

  it('dry-runs only when the option precedes the script', async () => {
    await fs.writeFile(
      path.join(projectDirPath, 'probe.js'),
      "console.log(`executed:${process.argv.slice(2).join(',')}`);\n"
    );

    const dryRunResult = await spawnAsync(runtimePath, [binIndexPath, 'run', '--quiet-env', '--dry-run', 'probe.js'], {
      cwd: projectDirPath,
      env: { PATH: process.env.PATH },
    });
    expect(dryRunResult.stdout).toContain('Would run: node probe.js');
    expect(dryRunResult.stdout).not.toContain('executed:');
    expect(dryRunResult.status).toBe(0);

    const forwardedResult = await spawnAsync(
      runtimePath,
      [binIndexPath, 'run', '--quiet-env', 'probe.js', '--dry-run'],
      {
        cwd: projectDirPath,
        env: { PATH: process.env.PATH },
      }
    );
    expect(forwardedResult.stdout).toBe('executed:--dry-run\n');
    expect(forwardedResult.status).toBe(0);

    const separatedResult = await spawnAsync(
      runtimePath,
      [binIndexPath, 'run', '--quiet-env', 'probe.js', '--dry-run', '--', '--child'],
      {
        cwd: projectDirPath,
        env: { PATH: process.env.PATH },
      }
    );
    expect(separatedResult.stdout).toBe('executed:--dry-run,--,--child\n');
    expect(separatedResult.status).toBe(0);
  });

  it('recognizes negated, grouped, and attached wb options before the script', async () => {
    await fs.writeFile(path.join(projectDirPath, 'probe.js'), "console.log('executed');\n");

    const negatedResult = await spawnAsync(
      runtimePath,
      [binIndexPath, 'run', '--no-auto-cascade-env', '--quiet-env', 'probe.js'],
      {
        cwd: projectDirPath,
        env: { PATH: process.env.PATH },
      }
    );
    expect(negatedResult.stdout).toBe('executed\n');
    expect(negatedResult.status).toBe(0);

    const groupedResult = await spawnAsync(runtimePath, [binIndexPath, 'run', '-dv', 'probe.js'], {
      cwd: projectDirPath,
      env: { PATH: process.env.PATH },
    });
    expect(groupedResult.stdout).toContain('Would run: node probe.js');
    expect(groupedResult.stdout).not.toContain('executed');
    expect(groupedResult.status).toBe(0);

    const attachedValueResult = await spawnAsync(
      runtimePath,
      [binIndexPath, 'run', `-w${projectDirPath}`, '--quiet-env', 'probe.js'],
      {
        env: { PATH: process.env.PATH },
      }
    );
    expect(attachedValueResult.stdout).toBe('executed\n');
    expect(attachedValueResult.status).toBe(0);
  });

  it('recognizes explicit boolean option values before the script', async () => {
    await fs.writeFile(path.join(projectDirPath, 'probe.js'), "console.log('executed');\n");

    for (const optionArgs of [['--dry-run', 'false'], ['-d=false'], ['-d', 'false']]) {
      const result = await spawnAsync(runtimePath, [binIndexPath, 'run', '--quiet-env', ...optionArgs, 'probe.js'], {
        cwd: projectDirPath,
        env: { PATH: process.env.PATH },
      });
      expect(result.stderr).toBe('');
      expect(result.stdout).toBe('executed\n');
      expect(result.status).toBe(0);
    }
  });

  it('preserves child arguments resembling an internal boundary marker', async () => {
    await fs.writeFile(path.join(projectDirPath, 'probe.js'), 'console.log(process.argv.slice(2).join(","));\n');

    const result = await spawnAsync(
      runtimePath,
      [binIndexPath, 'run', '--quiet-env', 'probe.js', '--', '__WB_RUN_SCRIPT_ARGS__', 'omega'],
      {
        cwd: projectDirPath,
        env: { PATH: process.env.PATH },
      }
    );
    expect(result.stdout).toBe('--,__WB_RUN_SCRIPT_ARGS__,omega\n');
    expect(result.status).toBe(0);
  });

  it.if(isFnoxAvailable)('rejects an invalid WB_ENV in a standalone script directory', async () => {
    await fs.writeFile(
      path.join(projectDirPath, 'fnox.toml'),
      '[secrets]\nWB_ENV = { default = "prodcution" }\n\n[profiles.development]\n'
    );
    await fs.writeFile(path.join(projectDirPath, 'probe.js'), "console.log('executed');\n");

    const result = await spawnAsync(runtimePath, [binIndexPath, 'run', '--quiet-env', 'probe.js'], {
      cwd: projectDirPath,
      env: { PATH: process.env.PATH },
    });
    expect(result.stdout).not.toContain('executed');
    expect(result.stderr).toContain('WB_ENV must be one of development, test, staging, or production');
    expect(result.status).toBe(1);
  });

  it('exposes the selected fallback WB_ENV in standalone script directories', async () => {
    await fs.writeFile(path.join(projectDirPath, 'probe.js'), 'console.log(process.env.WB_ENV);\n');

    const result = await spawnAsync(
      runtimePath,
      [binIndexPath, 'run', '--quiet-env', '--cascade-env', 'production', 'probe.js'],
      {
        cwd: projectDirPath,
        env: { PATH: process.env.PATH },
      }
    );
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe('production\n');
    expect(result.status).toBe(0);
  });

  it('preserves numeric-looking child arguments', async () => {
    await fs.writeFile(path.join(projectDirPath, 'probe.js'), 'console.log(JSON.stringify(process.argv.slice(2)));\n');

    const result = await spawnAsync(
      runtimePath,
      [binIndexPath, 'run', '--quiet-env', 'probe.js', '001', '1e3', '0x10'],
      {
        cwd: projectDirPath,
        env: { PATH: process.env.PATH },
      }
    );
    expect(result.stdout).toBe('["001","1e3","0x10"]\n');
    expect(result.status).toBe(0);
  });

  it("restores Yarn's temporary bin folder on the full CLI path", async () => {
    const berryBinDirPath = path.join(projectDirPath, 'berry-bin');
    await fs.mkdir(berryBinDirPath);
    await fs.writeFile(path.join(berryBinDirPath, 'run-probe'), '#!/bin/sh\necho pnp-run-ok\n', { mode: 0o755 });
    await fs.writeFile(
      path.join(projectDirPath, 'probe.js'),
      "import { execFileSync } from 'node:child_process';\nprocess.stdout.write(execFileSync('run-probe'));\n"
    );

    const result = await spawnAsync(runtimePath, [binIndexPath, 'run', '--quiet-env', 'probe.js'], {
      cwd: projectDirPath,
      env: { PATH: `${berryBinDirPath}:${process.env.PATH}`, BERRY_BIN_FOLDER: berryBinDirPath },
    });
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe('pnp-run-ok\n');
    expect(result.status).toBe(0);
  });

  it('warns when a bun-node shim wins node resolution on PATH', async () => {
    await fs.writeFile(path.join(projectDirPath, 'probe.js'), "console.log('executed');\n");
    // The shim delegates to node so child processes still work under the test.
    const shimDirPath = path.join(projectDirPath, 'bun-node-review');
    await fs.mkdir(shimDirPath);
    await fs.writeFile(path.join(shimDirPath, 'node'), `#!/bin/sh\nexec "${nodePath}" "$@"\n`, { mode: 0o755 });

    const result = await spawnAsync(runtimePath, [binIndexPath, 'run', '--quiet-env', 'probe.js'], {
      cwd: projectDirPath,
      env: { PATH: `${shimDirPath}:${process.env.PATH}` },
    });
    expect(result.stderr).toContain('is a Bun shim');
    expect(result.stdout).toContain('executed');
    expect(result.status).toBe(0);
  });

  it('does not warn about a trailing bun-node fallback that loses node resolution', async () => {
    // oven/bun images append bun-node-fallback-bin (node -> bun) at the END of PATH; while a real
    // node precedes it, wb must stay silent instead of telling users to remove a `[run] bun`
    // setting they do not have.
    await fs.writeFile(path.join(projectDirPath, 'probe.js'), "console.log('executed');\n");
    const realNodeDirPath = path.join(projectDirPath, 'real-node-bin');
    await fs.mkdir(realNodeDirPath);
    await fs.writeFile(path.join(realNodeDirPath, 'node'), `#!/bin/sh\nexec "${nodePath}" "$@"\n`, {
      mode: 0o755,
    });
    const fallbackDirPath = path.join(projectDirPath, 'bun-node-fallback-bin');
    await fs.mkdir(fallbackDirPath);
    await fs.symlink(nodePath, path.join(fallbackDirPath, 'node'));

    const result = await spawnAsync(runtimePath, [binIndexPath, 'run', '--quiet-env', 'probe.js'], {
      cwd: projectDirPath,
      env: { PATH: `${realNodeDirPath}:${process.env.PATH}:${fallbackDirPath}` },
    });
    expect(result.stderr).not.toContain('Bun shim');
    expect(result.stdout).toContain('executed');
    expect(result.status).toBe(0);
  });

  it('preserves shutdown signals through the full CLI path', async () => {
    await fs.writeFile(path.join(projectDirPath, 'wait.js'), "console.log('ready');\nsetInterval(() => {}, 1_000);\n");

    const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      const child = childProcess.spawn(
        'bun',
        [sourceIndexPath, '--working-dir', projectDirPath, '--quiet-env', 'run', 'wait.js'],
        {
          env: { PATH: process.env.PATH },
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      );
      const timeout = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error('Timed out waiting for the run child process'));
      }, 5000);
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (output: string) => {
        if (output.includes('ready')) child.kill('SIGINT');
      });
      child.on('error', reject);
      child.on('close', (code, signal) => {
        clearTimeout(timeout);
        resolve({ code, signal });
      });
    });
    expect(result.code).toBeNull();
    expect(result.signal).toBe('SIGINT');
  });

  it('runs package scripts with Bun in Bun projects', async () => {
    await fs.writeFile(
      path.join(projectDirPath, 'package.json'),
      JSON.stringify({ packageManager: 'bun@1.3.14', scripts: { probe: 'node probe.js' } })
    );
    await fs.writeFile(
      path.join(projectDirPath, 'probe.js'),
      "console.log(`bun-script:${process.argv.slice(2).join(',')}`);\n"
    );

    const result = await spawnAsync(runtimePath, [binIndexPath, 'run', '--quiet-env', 'probe', 'argument'], {
      cwd: projectDirPath,
      env: { PATH: process.env.PATH },
    });
    expect(result.stderr).toContain('$ node probe.js argument');
    expect(result.stdout).toBe('bun-script:argument\n');
    expect(result.status).toBe(0);
  });

  it('bypasses the same-named package script and runs the local binary instead', async () => {
    const probeScript = 'wb run probe argument';
    await fs.writeFile(
      path.join(projectDirPath, 'package.json'),
      JSON.stringify({ packageManager: 'bun@1.3.14', scripts: { probe: probeScript } })
    );
    const binDirPath = path.join(projectDirPath, 'node_modules', '.bin');
    await fs.mkdir(binDirPath, { recursive: true });
    await fs.writeFile(path.join(binDirPath, 'probe'), '#!/bin/sh\necho "bin:$@"\n', { mode: 0o755 });

    const result = await spawnAsync(runtimePath, [binIndexPath, 'run', '--quiet-env', 'probe', 'argument'], {
      cwd: projectDirPath,
      // Simulate being spawned from the "probe" package script, where `bun run probe` would
      // re-enter the script itself forever.
      env: { PATH: process.env.PATH, npm_lifecycle_event: 'probe', npm_lifecycle_script: probeScript },
    });
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe('bin:argument\n');
    expect(result.status).toBe(0);
  });

  it('bypasses the same-named package script when run from a manifest-less subdirectory', async () => {
    const probeScript = 'wb --working-dir subdir run probe argument';
    await fs.writeFile(
      path.join(projectDirPath, 'package.json'),
      JSON.stringify({ packageManager: 'bun@1.3.14', scripts: { probe: probeScript } })
    );
    const subDirPath = path.join(projectDirPath, 'subdir');
    await fs.mkdir(subDirPath, { recursive: true });
    const binDirPath = path.join(projectDirPath, 'node_modules', '.bin');
    await fs.mkdir(binDirPath, { recursive: true });
    await fs.writeFile(path.join(binDirPath, 'probe'), '#!/bin/sh\necho "bin:$@"\n', { mode: 0o755 });

    const result = await spawnAsync(
      runtimePath,
      [binIndexPath, '--working-dir', subDirPath, '--quiet-env', 'run', 'probe', 'argument'],
      {
        cwd: projectDirPath,
        // `bun run probe` from the manifest-less subdirectory would still find and re-enter the
        // ancestor package's script, so the guard must match the nearest ancestor manifest.
        env: { PATH: process.env.PATH, npm_lifecycle_event: 'probe', npm_lifecycle_script: probeScript },
      }
    );
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe('bin:argument\n');
    expect(result.status).toBe(0);
  });

  it('still runs the destination package script when a same-named script delegates across packages', async () => {
    const childDirPath = path.join(projectDirPath, 'cross-package');
    await fs.mkdir(childDirPath, { recursive: true });
    await fs.writeFile(
      path.join(projectDirPath, 'package.json'),
      JSON.stringify({ packageManager: 'bun@1.3.14', scripts: { probe: 'wb --working-dir cross-package run probe' } })
    );
    await fs.writeFile(
      path.join(childDirPath, 'package.json'),
      JSON.stringify({ packageManager: 'bun@1.3.14', scripts: { probe: 'node -e "console.log(\'child-probe-ran\')"' } })
    );

    const result = await spawnAsync(
      runtimePath,
      [binIndexPath, '--working-dir', childDirPath, '--quiet-env', 'run', 'probe'],
      {
        cwd: projectDirPath,
        // Simulate delegation from the outer package's "probe" script: the lifecycle event
        // matches the target, but the destination declares a different script text.
        env: {
          PATH: process.env.PATH,
          npm_lifecycle_event: 'probe',
          npm_lifecycle_script: 'wb --working-dir cross-package run probe',
        },
      }
    );
    expect(result.stdout).toContain('child-probe-ran');
    expect(result.status).toBe(0);
  });

  it('prints usage instead of starting a runtime without a script', async () => {
    const result = await spawnAsync(runtimePath, [binIndexPath, 'run'], {
      cwd: projectDirPath,
      env: { PATH: process.env.PATH },
    });
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('Usage: wb run <script> [args...]\n');
    expect(result.status).toBe(1);
  });
});
