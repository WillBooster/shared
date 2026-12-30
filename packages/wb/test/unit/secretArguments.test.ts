import { expect, it } from 'bun:test';

import { parse, UsageError } from '@willbooster/args';

import { openCliCommand } from '../../src/commands/openCli.js';
import { prismaCommand } from '../../src/commands/prisma.js';
import { waitOnCommand } from '../../src/commands/waitOn.js';

it.each([
  [openCliCommand, []],
  [waitOnCommand, []],
  [prismaCommand, ['studio']],
] as const)('hides a URL with a token when an extra argument makes the command line invalid', (command, path) => {
  const url = 'https://example.com/?token=FAKE';
  let message = '';
  try {
    parse(command as Parameters<typeof parse>[0], [...path, url, 'extra']);
  } catch (error) {
    expect(error).toBeInstanceOf(UsageError);
    message = String(error);
  }
  expect(message).toContain('too many arguments');
  expect(message).not.toContain('FAKE');
});
