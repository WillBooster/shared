import { afterEach, expect, mock, spyOn, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { inspectReleaseArchive } from '../../src/release/archiveInspection.js';

const warn = spyOn(console, 'warn').mockImplementation(() => {});
const publicNpm = { access: 'public', registry: 'https://registry.npmjs.org/' };
afterEach(() => warn.mockClear());

test.each([
  [
    'a refusal that only holds for security updates',
    { outcome: 'refuse', refusals: [{ ruleId: 'new-source' }] },
    'new-source in the package',
  ],
  ['an undecided inspection', { outcome: 'temporary-failure' }, 'temporary-failure'],
])('warns about %s', async (_case, answer, reason) => {
  await inspect(() => Response.json({ json: answer }));

  expect(String(warn.mock.calls[0])).toContain(reason);
});

test('lets the release go on when the service cannot inspect the archive', async () => {
  await inspect(() => new Response('broken', { status: 400 }));
  await inspect(() => Response.json({ json: {} }));

  expect(warn).toHaveBeenCalledTimes(2);
});

test('stops waiting to ask again for an identity token when the time for the inspection is over', async () => {
  const deadline = new AbortController();
  const timeout = spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
  let abortedAt = 0;
  // The release logs this right before the wait, which takes at least a second.
  const info = spyOn(console, 'info').mockImplementation(() => {
    setTimeout(() => {
      abortedAt = performance.now();
      deadline.abort(new Error('deadline'));
    });
  });
  try {
    await inspect(() => new Response('', { status: 503 }), undefined, true, true);
    expect(abortedAt).toBeGreaterThan(0);
    expect(performance.now() - abortedAt).toBeLessThan(900);
  } finally {
    info.mockRestore();
    timeout.mockRestore();
  }

  expect(warn).toHaveBeenCalledTimes(1);
});

test('accepts an archive without a warning', async () => {
  await inspect(() => Response.json({ json: { outcome: 'pass', refusals: [] } }));

  expect(warn).not.toHaveBeenCalled();
});

test.each([
  { access: 'restricted', registry: 'https://registry.npmjs.org/' },
  { access: 'public', registry: 'https://npm.example.com/' },
  {},
])('sends no archive of a package that may be private: %j', async (publishConfig) => {
  const respond = mock(() => new Response());
  await inspect(respond, publishConfig);

  expect(respond).not.toHaveBeenCalled();
});

test.each([
  ['the previous version', true, { archive: btoa('previous'), version: '0.9.0-beta.1' }],
  ['nothing without a previous version', false, undefined],
])('sends a package of our own registry with %s', async (_case, hasPrevious, previous) => {
  const requests: unknown[] = [];
  const publishConfig = { registry: 'https://verdaccio-production-e389.up.railway.app' };
  await inspect(
    async (request) => {
      requests.push(await request.json());
      return Response.json({ json: { outcome: 'pass' } });
    },
    publishConfig,
    true,
    false,
    hasPrevious
  );

  expect(requests).toEqual([
    { json: { archive: btoa('archive'), isPrivate: true, name: '@example/package', previous, version: '1.0.0' } },
  ]);
  expect(warn).toHaveBeenCalledTimes(hasPrevious ? 0 : 1);
});

test('fails for a package that npm cannot pack', async () => {
  await expect(inspect(() => new Response(), undefined, false)).rejects.toThrow('npm failed');
});

async function inspect(
  respond: (request: Request) => Response | Promise<Response>,
  publishConfig: object = publicNpm,
  canPack = true,
  hasIdentity = false,
  hasPrevious = false
): Promise<void> {
  const service = Bun.serve({ port: 0, fetch: respond });
  const pkgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-archive-inspection-test-'));
  try {
    fs.writeFileSync(
      path.join(pkgDir, 'package.json'),
      JSON.stringify({ name: '@example/package', publishConfig, version: '1.0.0' })
    );
    const url = `http://localhost:${service.port}`;
    const env = { PKG_PREFLIGHT_URL: url, ...(hasIdentity && { ACTIONS_ID_TOKEN_REQUEST_URL: `${url}/token?` }) };
    await inspectReleaseArchive(pkgDir, env, async (args) => {
      if (!canPack && args[0] === 'pack') throw new Error('npm failed');
      if (args[0] !== 'pack') return;
      const isPrevious = args[1] === '@example/package@latest';
      const registry = args[args.indexOf('--registry') + 1];
      if (isPrevious && (!hasPrevious || registry !== 'https://verdaccio-production-e389.up.railway.app/'))
        throw new Error('E404');
      const version = isPrevious ? '0.9.0-beta.1' : '1.0.0';
      const filePath = path.join(args.at(-1) as string, `example-package-${version}.tgz`);
      fs.writeFileSync(filePath, isPrevious ? 'previous' : 'archive');
    });
  } finally {
    await service.stop(true);
    fs.rmSync(pkgDir, { force: true, recursive: true });
  }
}
