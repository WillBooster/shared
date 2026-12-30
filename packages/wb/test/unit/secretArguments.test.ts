import { expect, it } from 'bun:test';

import { parse, UsageError } from '@willbooster/args';

import { buildIfNeededCommand } from '../../src/commands/buildIfNeeded.js';
import { concurrentlyCommand } from '../../src/commands/concurrently.js';
import { dotenvCommand } from '../../src/commands/dotenv.js';
import { openCliCommand } from '../../src/commands/openCli.js';
import { prismaCommand } from '../../src/commands/prisma.js';
import { releaseCommand } from '../../src/commands/release.js';
import { retryCommand } from '../../src/commands/retry.js';
import { runCommand } from '../../src/commands/run.js';
import { startCommand } from '../../src/commands/start.js';
import { waitOnCommand } from '../../src/commands/waitOn.js';

const secret = 'https://user:FAKE@example.com/?token=FAKE';

// A credential in a URL or a shell command must not reach the log of a run with a malformed command line.
it.each([
  [buildIfNeededCommand, ['--command', 'build', secret]],
  [concurrentlyCommand, ['--success', secret]],
  [dotenvCommand, [`--${secret}`, 'echo']],
  [openCliCommand, [secret, 'extra']],
  [prismaCommand, ['migrate', 'resolve', secret]],
  [prismaCommand, ['studio', secret, 'extra']],
  [releaseCommand, [`--${secret}`]],
  [retryCommand, ['-r', secret]],
  [runCommand, [`--verbose=${secret}`]],
  [startCommand, [`--${secret}`]],
  [waitOnCommand, [secret, 'extra']],
])('quotes no credential in the usage error of %p with %j', (command, argv) => {
  let error: unknown;
  try {
    parse(command as Parameters<typeof parse>[0], argv);
  } catch (error_) {
    error = error_;
  }
  expect(error).toBeInstanceOf(UsageError);
  expect(String(error)).not.toContain('FAKE');
});
