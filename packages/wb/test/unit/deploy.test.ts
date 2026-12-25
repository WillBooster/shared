import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { readCloudflareEnvFiles, selectInheritedRemoteSecretNames } from '../../src/commands/deploy.js';
import { quoteDotenvValue } from '../../src/commands/genDevVars.js';
import { resolveDeployCloudflareConfig, resolveLocalCloudflareConfig } from '../../src/utils/cloudflareConfig.js';
import { selectDeclaredSecrets } from '../../src/utils/workerSecrets.js';
import { createCloudflareProjectDir } from '../helpers/cloudflareProject.js';

describe('resolving cloudflare.config.ts', () => {
  let dirPath: string;

  beforeEach(async () => {
    dirPath = await createCloudflareProjectDir();
  });

  afterEach(async () => {
    await fs.rm(dirPath, { force: true, recursive: true });
  });

  it('evaluates the config for the given mode under the given environment', async () => {
    await fs.writeFile(
      path.join(dirPath, 'cloudflare.config.ts'),
      `import { bindings, defineConfig } from 'cf/config';

      export default defineConfig(({ mode }) => ({
        accountId: 'acc-1',
        worker: {
          name: mode === 'staging' ? 'my-app-staging' : 'my-app',
          compatibilityDate: '2026-09-01',
          env: {
            WB_ENV: bindings.text(mode ?? 'development'),
            LIMITS: bindings.json({ max: 3 }),
            BUILD_MARKER: bindings.text(process.env.WB_TEST_BUILD_MARKER ?? 'absent'),
            AUTH_SECRET: bindings.secret(),
            DB: bindings.d1({ name: \`my-app-\${mode}\`, id: mode === 'staging' ? 'stg-id' : 'prod-id' }),
            CACHE: bindings.kv({ id: 'kv-id' }),
            OMITTED: mode === 'staging' && bindings.secret(),
          },
        },
      }));`
    );

    expect(resolveLocalCloudflareConfig({ dirPath, env: process.env }, 'production')).toEqual({
      workerName: 'my-app',
      accountId: 'acc-1',
      vars: { WB_ENV: 'production', LIMITS: { max: 3 }, BUILD_MARKER: 'absent' },
      secretNames: ['AUTH_SECRET'],
      envKeys: ['WB_ENV', 'LIMITS', 'BUILD_MARKER', 'AUTH_SECRET', 'DB', 'CACHE'],
      d1Databases: [{ binding: 'DB', name: 'my-app-production', id: 'prod-id' }],
      containerImages: [],
    });
    // The deploy preflight must see the config under the environment its build gets.
    const staging = resolveDeployCloudflareConfig({ dirPath }, 'staging', {
      ...process.env,
      WB_TEST_BUILD_MARKER: 'build',
    });
    expect(staging?.vars.BUILD_MARKER).toBe('build');
    expect(staging?.workerName).toBe('my-app-staging');
    expect(staging?.secretNames).toEqual(['AUTH_SECRET', 'OMITTED']);
    expect(staging?.d1Databases).toEqual([{ binding: 'DB', name: 'my-app-staging', id: 'stg-id' }]);
  });

  it('returns undefined without a config and throws for one that cannot be evaluated', async () => {
    expect(resolveLocalCloudflareConfig({ dirPath, env: process.env }, 'production')).toBeUndefined();

    await fs.writeFile(path.join(dirPath, 'cloudflare.config.ts'), `throw new Error('Migration incomplete.');`);
    expect(() => resolveLocalCloudflareConfig({ dirPath, env: process.env }, 'production')).toThrow(
      'Migration incomplete.'
    );

    await fs.writeFile(path.join(dirPath, 'cloudflare.config.ts'), 'export default { worker: { name: 1 } };');
    expect(() => resolveLocalCloudflareConfig({ dirPath, env: process.env }, 'production')).toThrow(
      '"path":["worker","name"]'
    );
  });
});

describe('readCloudflareEnvFiles', () => {
  let rootDirPath: string;
  let dirPath: string;

  beforeEach(async () => {
    rootDirPath = await fs.mkdtemp(path.join(os.tmpdir(), 'wb-deploy-test-'));
    dirPath = path.join(rootDirPath, 'packages', 'server');
    await fs.mkdir(dirPath, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(rootDirPath, { force: true, recursive: true });
  });

  it('reads the file at the monorepo root as well as beside the Worker config', async () => {
    expect(readCloudflareEnvFiles(dirPath, rootDirPath)).toEqual({});

    // file_path_1 is repo-relative, so CI commonly writes the token at the root even though the
    // Worker lives in a workspace; reading only the workspace would silently lose the token.
    await fs.writeFile(path.join(rootDirPath, '.env.cloudflare'), 'CLOUDFLARE_API_TOKEN=root-token\n');
    expect(readCloudflareEnvFiles(dirPath, rootDirPath)).toEqual({ CLOUDFLARE_API_TOKEN: 'root-token' });

    await fs.writeFile(path.join(dirPath, '.env.cloudflare'), 'CLOUDFLARE_API_TOKEN=own-token\n');
    // Nearer wins.
    expect(readCloudflareEnvFiles(dirPath, rootDirPath)).toEqual({ CLOUDFLARE_API_TOKEN: 'own-token' });
  });

  it('reads a non-monorepo project once rather than twice', async () => {
    await fs.writeFile(path.join(rootDirPath, '.env.cloudflare'), 'CLOUDFLARE_API_TOKEN=token\n');
    expect(readCloudflareEnvFiles(rootDirPath, rootDirPath)).toEqual({ CLOUDFLARE_API_TOKEN: 'token' });
  });

  it('ignores the root file when the caller passes no root directory', async () => {
    // A caller that isolates the workspace by passing rootDirPath as undefined must not
    // authenticate with the root's token.
    await fs.writeFile(path.join(rootDirPath, '.env.cloudflare'), 'CLOUDFLARE_API_TOKEN=root-token\n');
    expect(readCloudflareEnvFiles(dirPath, undefined)).toEqual({});

    await fs.writeFile(path.join(dirPath, '.env.cloudflare'), 'CLOUDFLARE_API_TOKEN=own-token\n');
    expect(readCloudflareEnvFiles(dirPath, undefined)).toEqual({ CLOUDFLARE_API_TOKEN: 'own-token' });
  });
});

describe('selectDeclaredSecrets', () => {
  it('takes the effective environment before fnox, keeps empty values, and reports valueless secrets as missing', () => {
    expect(
      selectDeclaredSecrets(
        ['AUTH_SECRET', 'CLEARED_SECRET', 'CI_ONLY_SECRET', 'MISSING_SECRET'],
        { AUTH_SECRET: 'from-fnox', CLEARED_SECRET: '', UNDECLARED: 'never-pushed' },
        { AUTH_SECRET: 'effective', CI_ONLY_SECRET: 'from-ci' }
      )
    ).toEqual({
      missingSecretNames: ['MISSING_SECRET'],
      secrets: { AUTH_SECRET: 'effective', CLEARED_SECRET: '', CI_ONLY_SECRET: 'from-ci' },
    });
  });
});

describe('selectInheritedRemoteSecretNames', () => {
  it('keeps only remote secrets the deploy neither overwrites nor replaces', () => {
    expect(
      selectInheritedRemoteSecretNames(
        ['AUTH_SECRET', 'CLEARED_SECRET', 'DASHBOARD_ONLY_TOKEN', 'NOW_A_VAR', 'NOW_A_BINDING'],
        // An explicitly empty value is still an overwrite of the remote secret, so it is
        // counted by the payload, not as inherited.
        { AUTH_SECRET: 'auth', CLEARED_SECRET: '' },
        ['NOW_A_VAR', 'NOW_A_BINDING']
      )
    ).toEqual(['DASHBOARD_ONLY_TOKEN']);
  });

  it('correctly handles prototype properties of Object (e.g. toString)', () => {
    expect(selectInheritedRemoteSecretNames(['toString', 'constructor', 'hasOwnProperty', 'valueOf'], {}, [])).toEqual([
      'toString',
      'constructor',
      'hasOwnProperty',
      'valueOf',
    ]);
  });
});

describe('quoteDotenvValue', () => {
  // The expected lines are what the `dotenv` package, which the local Worker runtime uses, reads back as the value.
  it('uses the first quoting that keeps the value', () => {
    expect(quoteDotenvValue('K', String.raw`plain\n #hash "double"` + '\nline2')).toBe(
      String.raw`'plain\n #hash "double"` + "\nline2'"
    );
    expect(quoteDotenvValue('K', "a'b#c")).toBe("`a'b#c`");
    expect(quoteDotenvValue('K', "tick`'\nline2")).toBe('"tick`\'' + String.raw`\nline2"`);
    expect(quoteDotenvValue('K', 'a\r\nb')).toBe(String.raw`"a\r\nb"`);
  });

  it('rejects a value that no quoting keeps', () => {
    expect(() => quoteDotenvValue('K', 'a\r"#b')).toThrow('losslessly');
    expect(() => quoteDotenvValue('K', 'a\\')).toThrow('losslessly');
    expect(() => quoteDotenvValue('K', "a'b`" + String.raw`\n`)).toThrow('losslessly');
  });

  it('rejects a key whose line the Worker runtime skips', () => {
    expect(() => quoteDotenvValue('api/token', 'x')).toThrow('api/token');
  });
});
