import { describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  findDescendantProjects,
  findSelfProject,
  findWorkspacePackageDirs,
  getAbsoluteFileDatabaseUrlPath,
} from '../../src/project.js';
import { usesBunRuntime } from '../../src/utils/runtime.js';
import { createTempDir, initializeProjectDirectory } from '../helpers/shared.js';

const tempDir = createTempDir();

describe('project', () => {
  it.each([
    { dirName: 'app', expected: 1 },
    { dirName: 'monorepo', expected: 3 },
    { dirName: 'unusual-monorepo', expected: 3 },
  ])(
    'findAllProjects $dirName',
    async ({ dirName, expected }) => {
      const dirPath = path.join(tempDir, dirName);
      await initializeProjectDirectory(dirPath);

      const projects = await findDescendantProjects({}, false, dirPath);
      expect(projects?.descendants.length).toBe(expected);
    },
    5 * 60 * 1000
  );

  it('mirrors Yarn v1 workspace discovery: unions patterns and ignores the root manifest and node_modules', async () => {
    const dirPath = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wb-yarn-workspaces-'));
    try {
      for (const [relativePath, content] of [
        // Yarn 1.22.22 resolves each pattern independently and unions the results, so the
        // `!packages/a` "negation" is not an exclusion, and `**` must reach neither the root
        // manifest nor node_modules.
        ['package.json', { name: 'root', workspaces: ['**', '!packages/a'] }],
        ['packages/a/package.json', { name: 'a', version: '1.0.0' }],
        ['node_modules/dep/package.json', { name: 'dep', version: '1.0.0' }],
      ] as const) {
        await fs.promises.mkdir(path.join(dirPath, path.dirname(relativePath)), { recursive: true });
        await fs.promises.writeFile(path.join(dirPath, relativePath), JSON.stringify(content), 'utf8');
      }
      const packageJson = JSON.parse(await fs.promises.readFile(path.join(dirPath, 'package.json'), 'utf8')) as {
        workspaces: string[];
      };
      expect(await findWorkspacePackageDirs({ dirPath, packageJson, usesBunPackageManager: false })).toEqual([
        path.join(dirPath, 'packages', 'a'),
      ]);
      // Yarn also links lone-`?` patterns, which fast-glob's file globs cannot match on their own.
      expect(
        await findWorkspacePackageDirs({
          dirPath,
          packageJson: { workspaces: ['packages/?'] },
          usesBunPackageManager: false,
        })
      ).toEqual([path.join(dirPath, 'packages', 'a')]);
    } finally {
      await fs.promises.rm(dirPath, { recursive: true, force: true });
    }
  });

  it('detects bun from a mise.toml tool pin', async () => {
    // The tool-manifest signal supports repos that gitignore bun.lock and have no packageManager field.
    const dirPath = path.join(tempDir, 'app');
    await initializeProjectDirectory(dirPath);
    await fs.promises.writeFile(path.join(dirPath, 'mise.toml'), '[tools]\nnode = "24.0.0"\nbun = "latest"\n');

    const project = findSelfProject({}, false, dirPath);
    expect(project?.isBunAvailable).toBe(true);
  });

  it('prefers an explicit yarn packageManager over a mise.toml bun pin', async () => {
    // Yarn-era repositories may pin bun in mise.toml solely for `bunx`-based helpers
    // (e.g. `wb railway-env`); the explicit packageManager declaration must win.
    const dirPath = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wb-yarn-pm-'));
    try {
      await fs.promises.writeFile(
        path.join(dirPath, 'package.json'),
        JSON.stringify({ name: 'app', packageManager: 'yarn@4.17.0' })
      );
      await fs.promises.writeFile(path.join(dirPath, 'mise.toml'), '[tools]\nbun = "latest"\n');

      const project = findSelfProject({}, false, dirPath);
      expect(project?.usesBunPackageManager).toBe(false);
      // `wb run` must agree: the same precedence applies to the runtime detection.
      expect(usesBunRuntime(dirPath)).toBe(false);
    } finally {
      await fs.promises.rm(dirPath, { recursive: true, force: true });
    }
  });

  it('keeps the workspace root packageManager authoritative for the runtime detection', async () => {
    // A child workspace declaring its own non-Bun packageManager must not override the Bun root:
    // Project.usesBunPackageManager prefers the root declaration, and `wb run` must agree.
    const dirPath = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wb-bun-workspace-'));
    try {
      await fs.promises.mkdir(path.join(dirPath, '.git'));
      await fs.promises.writeFile(
        path.join(dirPath, 'package.json'),
        JSON.stringify({ name: 'root', packageManager: 'bun@1.3.14', workspaces: ['packages/*'] })
      );
      await fs.promises.writeFile(path.join(dirPath, 'bun.lock'), '');
      const childDirPath = path.join(dirPath, 'packages', 'child');
      await fs.promises.mkdir(childDirPath, { recursive: true });
      await fs.promises.writeFile(
        path.join(childDirPath, 'package.json'),
        JSON.stringify({ name: 'child', packageManager: 'yarn@4.17.0' })
      );

      expect(usesBunRuntime(childDirPath)).toBe(true);
    } finally {
      await fs.promises.rm(dirPath, { recursive: true, force: true });
    }
  });

  it('uses oxlint when declared', async () => {
    const dirPath = path.join(tempDir, 'app');
    await initializeProjectDirectory(dirPath);

    await fs.promises.writeFile(
      path.join(dirPath, 'package.json'),
      JSON.stringify(
        {
          name: '@test-fixtures/app',
          devDependencies: {
            oxlint: '1.60.0',
          },
        },
        undefined,
        2
      ) + '\n'
    );

    expect(findSelfProject({}, false, dirPath)?.preferredLinter).toBe('oxlint');
  });

  it('inherits oxlint from the workspace root', async () => {
    const dirPath = path.join(tempDir, 'monorepo');
    await initializeProjectDirectory(dirPath);

    await fs.promises.writeFile(
      path.join(dirPath, 'package.json'),
      JSON.stringify(
        {
          name: 'monorepo',
          workspaces: ['packages/*'],
          devDependencies: {
            oxlint: '1.60.0',
            typescript: '5.8.3',
          },
        },
        undefined,
        2
      ) + '\n'
    );

    expect(findSelfProject({}, false, path.join(dirPath, 'packages', 'sub1'))?.preferredLinter).toBe('oxlint');
  });

  it('resolves relative file DATABASE_URL values from the project directory', () => {
    const project = {
      dirPath: '/app/packages/server',
      env: { DATABASE_URL: 'file:../../drizzle/mount/prod.sqlite3' },
      rootDirPath: '/app',
    };

    expect(getAbsoluteFileDatabaseUrlPath(project)).toBe('/drizzle/mount/prod.sqlite3');
  });

  it('resolves root-relative file DATABASE_URL values from the repository root', () => {
    const project = {
      env: { DATABASE_URL: 'file:./drizzle/mount/prod.sqlite3' },
      rootDirPath: '/app',
    };

    expect(getAbsoluteFileDatabaseUrlPath(project)).toBe('/app/drizzle/mount/prod.sqlite3');
  });

  it.each([
    { webServer: '{ command, url: `${baseURL}/api/ping` }', expected: '/api/ping' },
    { webServer: "{ command, url: 'http://localhost:3000/health' }", expected: '/health' },
    // The member order wbfy writes, and braces inside the command.
    {
      webServer:
        "{ env: {\n...process.env,\nA: 'true',\n}, gracefulShutdown: { timeout: 500 }, command, url: `${baseURL}/api/ping` }",
      expected: '/api/ping',
    },
    { webServer: '{ command: `start --port ${port} "{}"`, url: `${baseURL}/api/ping` }', expected: '/api/ping' },
    { webServer: '{ command, url: `http://localhost:${port}` }', expected: '' },
    { webServer: "{ command, url: 'http://localhost' }", expected: '' },
    { webServer: '{ command, url: process.env.NEXT_PUBLIC_BASE_URL }', expected: '' },
    {
      webServer: "[{ command, url: process.env.APP_URL }, { command, url: 'http://localhost:4000/api/health' }]",
      expected: '',
    },
    { webServer: "{ command, url: process.env.APP_URL, env: { url: 'http://localhost:4000/nested' } }", expected: '' },
  ])('reads the path of the Playwright webServer url from $webServer', async ({ expected, webServer }) => {
    const dirPath = await fs.promises.mkdtemp(path.join(tempDir, 'playwright-'));
    await fs.promises.writeFile(path.join(dirPath, 'package.json'), JSON.stringify({ name: 'app' }));
    await fs.promises.writeFile(
      path.join(dirPath, 'playwright.config.ts'),
      `export default defineConfig({
  use: { baseURL },
  webServer: ${webServer},
  metadata: { url: 'http://localhost:3000/unrelated' },
});
`
    );

    expect(findSelfProject({}, false, dirPath)?.playwrightWebServerUrlPath).toBe(expected);
  });

  it.if(isMiseAvailable())('lets mise env override an already-activated shell env for project commands', async () => {
    const dirPath = path.join('..', 'shared-lib-node', 'test', 'fixtures', 'app3');
    const originalPort = process.env.PORT;
    try {
      process.env.PORT = '9999';
      const project = findSelfProject({ cascadeEnv: 'test' }, true, dirPath);

      expect(project?.env.PORT).toBe('5002');
      expect(project?.env.MISE_ENV).toBe('test');
    } finally {
      if (originalPort === undefined) {
        delete process.env.PORT;
      } else {
        process.env.PORT = originalPort;
      }
    }
  });
});

function isMiseAvailable(): boolean {
  return Bun.which('mise') !== null;
}
