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
  await inspect(() => Response.json({ json: { verdict: 'warn', findings: [], ...answer } }));

  expect(String(warn.mock.calls[0])).toContain(reason);
});

test('lets the release go on when the service cannot inspect the archive', async () => {
  await inspect(() => new Response('broken', { status: 400 }));
  await inspect(() => Response.json({ json: {} }));

  expect(warn).toHaveBeenCalledTimes(2);
});

test('accepts an archive without a warning', async () => {
  await inspect(() => Response.json({ json: { verdict: 'warn', outcome: 'pass', findings: [], refusals: [] } }));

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

test('fails for a package that npm cannot pack', async () => {
  await expect(inspect(() => new Response(), undefined, false)).rejects.toThrow('npm failed');
});

async function inspect(respond: () => Response, publishConfig: object = publicNpm, canPack = true): Promise<void> {
  const service = Bun.serve({ port: 0, fetch: respond });
  const pkgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-archive-inspection-test-'));
  try {
    fs.writeFileSync(
      path.join(pkgDir, 'package.json'),
      JSON.stringify({ name: '@example/package', publishConfig, version: '1.0.0' })
    );
    await inspectReleaseArchive(
      pkgDir,
      'a'.repeat(40),
      { PKG_PREFLIGHT_URL: `http://localhost:${service.port}` },
      async (args) => {
        if (!canPack) throw new Error('npm failed');
        if (args[0] === 'pack') fs.writeFileSync(path.join(args.at(-1) as string, 'example.tgz'), 'archive');
      }
    );
  } finally {
    await service.stop(true);
    fs.rmSync(pkgDir, { force: true, recursive: true });
  }
}
