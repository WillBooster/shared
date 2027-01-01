import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { spawnAsync } from '@willbooster/shared-lib-node/src';

import { buildWb } from '../helpers/build.js';

const wbDirPath = fileURLToPath(new URL('../..', import.meta.url));
const semanticReleaseBinPath = createRequire(import.meta.url).resolve('semantic-release/bin/semantic-release.js');
const nodePath = Bun.which('node');
if (!nodePath) throw new Error('node must be on PATH.');
const timeout = 60_000;

interface PublishedPackage {
  'dist-tags': Record<string, string>;
  name: string;
  versions: Record<string, unknown>;
}

// The npm registry API that `npm whoami` and `npm publish` use.
let published: PublishedPackage[] = [];
// Stands for pkg-preflight, which refuses every archive.
let stopsRelease = false;
let inspected: { archive: string; name: string; version: string }[] = [];
const registry = Bun.serve({
  port: 0,
  async fetch(request) {
    if (new URL(request.url).pathname === '/rpc/inspectReleaseArchive') {
      const { json } = (await request.json()) as { json: (typeof inspected)[number] };
      inspected.push(json);
      const findings = [{ ruleId: 'changed-lifecycle-script', filePath: 'package.json', hardFail: true }];
      return Response.json({ json: { verdict: 'fail', outcome: 'pass', stopsRelease, findings, refusals: [] } });
    }
    if (request.headers.get('authorization') !== 'Bearer valid') return Response.json({}, { status: 401 });
    if (new URL(request.url).pathname === '/npm/-/whoami') return Response.json({ username: 'test' });
    if (request.method !== 'PUT') return Response.json({}, { status: 404 });
    published.push((await request.json()) as PublishedPackage);
    return Response.json({ ok: true }, { status: 201 });
  },
});
const registryUrl = `http://localhost:${registry.port}/npm/`;

beforeAll(buildWb, 120_000);
beforeEach(() => {
  published = [];
  inspected = [];
});
afterAll(() => registry.stop(true));

test(
  'publishes the package in pkgRoot to its own registry on the dist-tag of the channel',
  async () => {
    const { manifest, output, status, tags } = await release({
      branches: [{ name: 'main', channel: 'next' }],
      env: { REGISTRY_TOKEN: 'valid' },
      manifest: { name: '@example/package', publishConfig: { registry: registryUrl } },
    });

    expect(status, output).toBe(0);
    expect(tags).toEqual(['v1.0.0']);
    expect(published.map((pkg) => [pkg.name, pkg['dist-tags'], Object.keys(pkg.versions)])).toEqual([
      ['@example/package', { next: '1.0.0' }, ['1.0.0']],
    ]);
    expect(manifest.version).toBe('1.0.0');
    // Another registry than npmjs.org may be private.
    expect(inspected).toEqual([]);
  },
  timeout
);

test.each([
  ['pushes no tag', true, []],
  ['only warns', false, ['v1.0.0']],
])(
  '%s when pkg-preflight refuses the archive, which the scripts of the package have completed',
  async (_case, stops, expectedTags) => {
    stopsRelease = stops;
    const binDirPath = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-npm-release-plugin-bin-'));
    try {
      const publishesPath = path.join(binDirPath, 'publishes');
      fs.writeFileSync(
        path.join(binDirPath, 'npm'),
        `#!/bin/sh
case "$*" in
  'publish '*--dry-run*) ;;
  'publish '*) echo x >> '${publishesPath}'; exit ;;
esac
exec '${Bun.which('npm')}' "$@"
`,
        { mode: 0o755 }
      );
      const { output, status, tags } = await release({
        env: { NPMJS_TOKEN: 'fake', PATH: `${binDirPath}:${process.env.PATH}` },
        manifest: {
          name: '@willbooster/wb',
          publishConfig: { access: 'public', registry: 'https://registry.npmjs.org/' },
          scripts: { prepack: 'cp built.txt packed.txt', prepublishOnly: 'echo built > built.txt' },
        },
      });

      expect(status === 0, output).toBe(!stops);
      expect(fs.existsSync(publishesPath)).toBe(!stops);
      expect(output).toContain('changed-lifecycle-script in package.json');
      expect(tags).toEqual(expectedTags);
      expect(inspected.map(({ name, version }) => [name, version])).toEqual([['@willbooster/wb', '1.0.0']]);
      const files = await new Bun.Archive(Buffer.from(inspected[0]!.archive, 'base64')).files();
      expect([...files.keys()].toSorted()).toEqual(['package/built.txt', 'package/package.json', 'package/packed.txt']);
    } finally {
      fs.rmSync(binDirPath, { force: true, recursive: true });
    }
  },
  timeout
);

test.each([
  ['publishes after one transparency log conflict', 'TLOG_CREATE_ENTRY_ERROR', 0, 2, ['@example/package']],
  ['does not repeat a publish that failed for another reason', 'E403', 1, 1, []],
])(
  '%s',
  async (_case, errorCode, expectedStatus, expectedAttempts, expectedNames) => {
    const binDirPath = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-npm-release-plugin-bin-'));
    try {
      const attemptsPath = path.join(binDirPath, 'attempts');
      fs.writeFileSync(
        path.join(binDirPath, 'npm'),
        `#!/bin/sh
if [ "$1" = publish ]; then
  echo x >> '${attemptsPath}'
  if [ "$(wc -l < '${attemptsPath}')" -eq 1 ]; then
    echo 'npm error code ${errorCode}' >&2
    exit 1
  fi
fi
exec '${Bun.which('npm')}' "$@"
`,
        { mode: 0o755 }
      );
      const { output, status } = await release({
        env: { PATH: `${binDirPath}:${process.env.PATH}`, REGISTRY_TOKEN: 'valid' },
        manifest: { name: '@example/package', publishConfig: { registry: registryUrl } },
      });

      expect(status, output).toBe(expectedStatus);
      expect(fs.readFileSync(attemptsPath, 'utf8').trim().split('\n')).toHaveLength(expectedAttempts);
      expect(published.map((pkg) => pkg.name)).toEqual(expectedNames);
    } finally {
      fs.rmSync(binDirPath, { force: true, recursive: true });
    }
  },
  timeout
);

test.each([
  ['the registry rejects the token', { REGISTRY_TOKEN: 'expired' }, registryUrl, 'npm whoami'],
  [
    'npmjs.org trusts no publisher and no token exists',
    { npm_config_loglevel: 'error' },
    'https://registry.npmjs.org/',
    'npm trusts no publisher of @willbooster/wb',
  ],
])(
  'pushes no tag when %s',
  async (_case, env, publishRegistry, reason) => {
    const { output, status, tags } = await release({
      env,
      manifest: {
        name: '@willbooster/wb',
        // Published, as in a repository that commits the released version.
        version: '25.2.0',
        publishConfig: { registry: publishRegistry },
      },
    });

    expect(status, output).not.toBe(0);
    expect(output).toContain(reason);
    expect(tags).toEqual([]);
    expect(published).toEqual([]);
  },
  timeout
);

test(
  'accepts credentials for npmjs.org',
  async () => {
    const { output, status } = await release({
      // Publishing would reach npmjs.org.
      args: ['--dry-run'],
      env: { NPMJS_TOKEN: 'fake' },
      manifest: {
        name: '@willbooster/wb',
        version: '25.2.0',
        publishConfig: { registry: 'https://registry.npmjs.org/' },
      },
    });

    expect(status, output).toBe(0);
  },
  timeout
);

test.each([
  ['a private package', {}, { private: true }],
  ['npmPublish: false', { npmPublish: false }, {}],
])(
  'writes the version without publishing for %s',
  async (_case, options, fields) => {
    const { manifest, output, status, tags } = await release({
      manifest: { name: 'unpublished-package', ...fields },
      options,
    });

    expect(status, output).toBe(0);
    expect(tags).toEqual(['v1.0.0']);
    expect(manifest.version).toBe('1.0.0');
    expect(published).toEqual([]);
  },
  timeout
);

/** Runs semantic-release in a new repository whose first release is due and which publishes the package in pkg/. */
async function release({
  args = [],
  branches = ['main'],
  env = {},
  manifest,
  options = {},
}: {
  args?: string[];
  branches?: unknown[];
  env?: Record<string, string>;
  manifest: Record<string, unknown>;
  options?: Record<string, unknown>;
}): Promise<{ manifest: Record<string, unknown>; output: string; status: number | null; tags: string[] }> {
  const dirPath = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-npm-release-plugin-test-'));
  try {
    const repoDirPath = path.join(dirPath, 'repo');
    const remoteDirPath = path.join(dirPath, 'remote.git');
    const manifestPath = path.join(repoDirPath, 'pkg', 'package.json');
    // Only what the release needs, so that npm and git read no user configuration and no CI service is detected.
    const cleanEnv = {
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_AUTHOR_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'test',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      HOME: dirPath,
      PATH: process.env.PATH,
      PKG_PREFLIGHT_URL: `http://localhost:${registry.port}`,
    };
    const git = async (cwd: string, ...gitArgs: string[]): Promise<string> => {
      const result = await spawnAsync('git', gitArgs, { cwd, env: cleanEnv });
      if (result.status !== 0) throw new Error(`git ${gitArgs.join(' ')} failed: ${result.stderr}`);
      return result.stdout.trim();
    };

    fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    fs.writeFileSync(path.join(repoDirPath, 'package.json'), JSON.stringify({ name: 'root', private: true }));
    fs.writeFileSync(path.join(repoDirPath, '.gitignore'), 'node_modules\n');
    fs.writeFileSync(
      path.join(repoDirPath, '.npmrc'),
      `${registryUrl.replace('http:', '')}:_authToken=\${REGISTRY_TOKEN}\n//registry.npmjs.org/:_authToken=\${NPMJS_TOKEN?}\n`
    );
    fs.writeFileSync(
      path.join(repoDirPath, '.releaserc.json'),
      JSON.stringify({
        branches,
        plugins: ['@semantic-release/commit-analyzer', ['@willbooster/wb', { pkgRoot: 'pkg', ...options }]],
      })
    );
    // Not under the alias @semantic-release/npm, which semantic-release would resolve to its own dependency first.
    fs.mkdirSync(path.join(repoDirPath, 'node_modules', '@willbooster'), { recursive: true });
    fs.symlinkSync(wbDirPath, path.join(repoDirPath, 'node_modules', '@willbooster', 'wb'));
    await git(dirPath, 'init', '--quiet', '--bare', '--initial-branch=main', remoteDirPath);
    await git(repoDirPath, 'init', '--quiet', '--initial-branch=main');
    await git(repoDirPath, 'remote', 'add', 'origin', `file://${remoteDirPath}`);
    await git(repoDirPath, 'add', '.');
    await git(repoDirPath, 'commit', '--quiet', '-m', 'fix: test');
    await git(repoDirPath, 'push', '--quiet', 'origin', 'main');

    const result = await spawnAsync(nodePath as string, [semanticReleaseBinPath, '--no-ci', ...args], {
      cwd: repoDirPath,
      env: { ...cleanEnv, ...env },
    });
    const tags = await git(remoteDirPath, 'tag', '--list');
    return {
      manifest: JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, unknown>,
      output: result.stdout + result.stderr,
      status: result.status,
      tags: tags.split('\n').filter(Boolean),
    };
  } finally {
    fs.rmSync(dirPath, { force: true, recursive: true });
  }
}
