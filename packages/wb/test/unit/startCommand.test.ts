import { describe, expect, it, setDefaultTimeout } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { spawnAsync } from '@willbooster/shared-lib-node/src';

// Every test runs the CLI from source in a child process, which took up to 2.7 seconds on CI.
setDefaultTimeout(30_000);

describe('wb start --help', () => {
  it('explains how to forward arguments after --', async () => {
    const result = await spawnAsync('bun', ['run', 'start', 'start', '--help'], { cwd: process.cwd() });
    const normalizedStdout = result.stdout.replaceAll(/\s+/g, ' ');

    expect(result.status).toBe(0);
    expect(normalizedStdout).toContain(`Use '--' to stop wb option parsing`);
    expect(normalizedStdout).toContain(`forward the remaining arguments to the underlying app command.`);
    expect(normalizedStdout).toContain(`Example: wb start -- --host 0.0.0.0`);
  });
});

describe('wb start --dry-run', () => {
  it('starts only the server when stdout is not a terminal', async () => {
    const stdout = await dryRunStart({ dependencies: { next: '16.3.6' } });

    expect(stdout).toContain('next dev');
    expect(stdout).not.toContain('wait-on');
    expect(stdout).not.toContain('open-cli');
  });

  it('selects webpack only for a Blitz app on Next.js 16', async () => {
    expect(await dryRunStart({ dependencies: { blitz: '3.0.2', next: '16.5.3' } })).toContain('next dev --webpack');
    expect(await dryRunStart({ dependencies: { blitz: '3.0.2', next: '15.5.31' } })).not.toContain('--webpack');
    expect(await dryRunStart({ dependencies: { next: '16.5.3' } })).not.toContain('--webpack');
  });

  it('serves a vinext app without cloudflare.config.ts on Node.js', async () => {
    const packageJson = { scripts: { build: 'vite build' }, dependencies: { next: '16.3.6', vinext: '1.4.9' } };
    const devStdout = await dryRunStart(packageJson);
    expect(devStdout).toContain('vite dev --port ');
    expect(devStdout).not.toContain('dev-vars');

    const testStdout = await dryRunStart(packageJson, ['--mode', 'test']);
    expect(testStdout).toMatch(/wb buildIfNeeded && .*vinext start --port /);
    expect(testStdout).not.toContain('dev-vars');
  });
});

async function dryRunStart(packageJson: object, args: string[] = []): Promise<string> {
  const temporaryDir = path.join(process.cwd(), '.tmp');
  fs.mkdirSync(temporaryDir, { recursive: true });
  const fixtureDir = fs.mkdtempSync(path.join(temporaryDir, 'wb-start-'));
  const cliPath = fileURLToPath(new URL('../../src/index.ts', import.meta.url));
  fs.writeFileSync(
    path.join(fixtureDir, 'package.json'),
    JSON.stringify({ name: 'wb-start-fixture', packageManager: 'bun@1.4.2', ...packageJson })
  );

  try {
    const result = await spawnAsync('bun', [
      cliPath,
      'start',
      '--dry-run',
      '--auto-cascade-env=false',
      '--working-dir',
      fixtureDir,
      ...args,
    ]);
    expect(result.status).toBe(0);
    return result.stdout;
  } finally {
    fs.rmSync(fixtureDir, { recursive: true, force: true });
  }
}
