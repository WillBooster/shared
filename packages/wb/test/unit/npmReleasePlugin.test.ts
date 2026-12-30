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
const registry = Bun.serve({
  port: 0,
  async fetch(request) {
    if (request.headers.get('authorization') !== 'Bearer valid') return Response.json({}, { status: 401 });
    if (new URL(request.url).pathname === '/npm/-/whoami') return Response.json({ username: 'test' });
    if (request.method !== 'PUT') return Response.json({}, { status: 404 });
    published.push((await request.json()) as PublishedPackage);
    return Response.json({ ok: true }, { status: 201 });
  },
});
const registryUrl = `http://localhost:${registry.port}/npm/`;

// Issues a GitHub OIDC token that npmjs.org accepts only for the package trusted-package.
const fakeOidc = `
globalThis.fetch = async (url) => {
  if (url.startsWith('https://oidc.example.com/')) return Response.json({ value: 'id-token' });
  if (url.endsWith('/-/npm/v1/oidc/token/exchange/package/trusted-package')) return Response.json({ token: 'x' }, { status: 201 });
  return Response.json({ message: 'not found' }, { status: 404 });
};
`;

beforeAll(buildWb, 120_000);
beforeEach(() => {
  published = [];
});
afterAll(() => registry.stop(true));

test(
  'publishes the package in pkgRoot to its own registry with NPM_TOKEN on the dist-tag of the channel',
  async () => {
    const { manifest, output, status, tags } = await release({
      branches: [{ name: 'main', channel: 'next' }],
      env: { NPM_TOKEN: 'valid' },
      manifest: { name: '@example/package', publishConfig: { registry: registryUrl } },
    });

    expect(status, output).toBe(0);
    expect(tags).toEqual(['v1.0.0']);
    expect(published.map((pkg) => [pkg.name, pkg['dist-tags'], Object.keys(pkg.versions)])).toEqual([
      ['@example/package', { next: '1.0.0' }, ['1.0.0']],
    ]);
    expect(manifest.version).toBe('1.0.0');
  },
  timeout
);

// The release workflow passes the npmjs.org token in NPM_TOKEN and that of another registry in .npmrc.
test.each([['project'], ['user']] as const)(
  "prefers the token that the %s's .npmrc holds for the registry to NPM_TOKEN",
  async (npmrcOwner) => {
    const { output, status } = await release({
      npmrcOwner,
      env: { NPM_TOKEN: 'of-another-registry', REGISTRY_TOKEN: 'valid' },
      manifest: { name: '@example/package', publishConfig: { registry: registryUrl } },
      npmrc: `${registryUrl.replace('http:', '')}:_authToken=\${REGISTRY_TOKEN}\n`,
    });

    expect(status, output).toBe(0);
    expect(published.map((pkg) => pkg.name)).toEqual(['@example/package']);
  },
  timeout
);

test.each([
  ['the registry rejects the token', { NPM_TOKEN: 'expired' }, registryUrl],
  [
    'npmjs.org trusts no publisher of the package',
    {
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'fake',
      ACTIONS_ID_TOKEN_REQUEST_URL: 'https://oidc.example.com/?v=1',
    },
    'https://registry.npmjs.org/',
  ],
])(
  'pushes no tag when %s',
  async (_case, env, publishRegistry) => {
    const { output, status, tags } = await release({
      env,
      manifest: { name: 'untrusted-package', publishConfig: { registry: publishRegistry } },
    });

    expect(status, output).not.toBe(0);
    expect(tags).toEqual([]);
    expect(published).toEqual([]);
  },
  timeout
);

test(
  'accepts trusted publishing without a token',
  async () => {
    const { output, status } = await release({
      // Publishing would reach npmjs.org.
      args: ['--dry-run'],
      env: {
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'fake',
        ACTIONS_ID_TOKEN_REQUEST_URL: 'https://oidc.example.com/?v=1',
      },
      manifest: { name: 'trusted-package', publishConfig: { registry: 'https://registry.npmjs.org/' } },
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
  npmrc = '',
  npmrcOwner = 'project',
  options = {},
}: {
  args?: string[];
  branches?: unknown[];
  env?: Record<string, string>;
  manifest: Record<string, unknown>;
  npmrc?: string;
  npmrcOwner?: 'project' | 'user';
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
    fs.writeFileSync(path.join(npmrcOwner === 'project' ? repoDirPath : dirPath, '.npmrc'), npmrc);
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
    const fakeOidcPath = path.join(dirPath, 'fakeOidc.mjs');
    fs.writeFileSync(fakeOidcPath, fakeOidc);
    await git(dirPath, 'init', '--quiet', '--bare', '--initial-branch=main', remoteDirPath);
    await git(repoDirPath, 'init', '--quiet', '--initial-branch=main');
    await git(repoDirPath, 'remote', 'add', 'origin', `file://${remoteDirPath}`);
    await git(repoDirPath, 'add', '.');
    await git(repoDirPath, 'commit', '--quiet', '-m', 'fix: test');
    await git(repoDirPath, 'push', '--quiet', 'origin', 'main');

    const result = await spawnAsync(nodePath as string, [semanticReleaseBinPath, '--no-ci', ...args], {
      cwd: repoDirPath,
      env: { ...cleanEnv, NODE_OPTIONS: `--import=${fakeOidcPath}`, ...env },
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
