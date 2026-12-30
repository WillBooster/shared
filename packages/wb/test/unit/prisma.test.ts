import { describe, expect, it } from 'bun:test';

import { parse } from '@willbooster/args';
import { spawnAsync } from '@willbooster/shared-lib-node/src';

import { buildForwardedOptions, prismaCommand } from '../../src/commands/prisma.js';

describe('prisma command option forwarding', () => {
  it.each([
    [['migrate-dev', '--create-only', '--name', 'add user'], `--create-only --name 'add user'`],
    [['migrate-dev', '-v', '--name', 'init', '--dry-run', '--skip-seed'], '--name init --skip-seed'],
    [['migrate-dev', '--create-only', '--', '--name', 'add user', '-v'], `--create-only --name 'add user' -v`],
    [['studio', './dev.db', '--port', '05', '--no-hints'], '--port 05 --no-hints'],
    [['push', '--schema', 'a.prisma', '--schema', 'b.prisma'], '--schema a.prisma --schema b.prisma'],
  ])('forwards the options of %j as they were given', (argv, expected) => {
    expect(buildForwardedOptions(parse(prismaCommand, argv))).toBe(expected);
  });

  it('explains -- passthrough in wb prisma --help output', async () => {
    const result = await spawnAsync('bun', ['run', 'start', 'prisma', '--help'], {
      cwd: process.cwd(),
    });
    const normalizedStdout = result.stdout.replaceAll(/\s+/g, ' ');

    expect(result.status).toBe(0);
    expect(normalizedStdout).toContain(`Use '--' to stop wb option parsing`);
    expect(normalizedStdout).toContain(`forward the remaining arguments to Prisma.`);
    expect(normalizedStdout).toContain(`Example: wb prisma migrate-dev -- --name init`);
  });
});
