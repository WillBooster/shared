import childProcess from 'node:child_process';
import fs from 'node:fs';

import { defineCommand } from '@willbooster/args';
import { getErrorMessage } from '@willbooster/shared-lib/src';

import { sharedOptions } from '../sharedOptions.js';
import { colorize } from '../utils/colorize.js';

const positionals = {
  target: {
    description: 'URL or file to open',
    required: true,
    // A URL can carry a token, which no error message, including those below, must print.
    secret: true,
    type: 'string',
  },
} as const;

const options = {
  optional: {
    description: 'Continue when the default application cannot be opened',
    type: 'boolean',
  },
} as const;

export const openCliCommand = defineCommand({
  name: 'open-cli',
  description: 'Open a URL or file in its default application',
  options: { ...sharedOptions, ...options },
  positionals,
  async run(argv) {
    try {
      if (!argv.target) throw new Error('A URL or file is required.');
      await openTarget(argv.target);
    } catch (error) {
      if (argv.optional && argv.target) {
        console.warn(
          colorize(
            'yellow',
            `Could not open ${describeTarget(argv.target)}: ${getErrorMessage(error)}. Open it manually.`
          )
        );
        return;
      }
      console.error(colorize('red', getErrorMessage(error)));
      process.exit(1);
    }
  },
});

/** Names the target without the parts of a URL that can hold a credential. */
function describeTarget(target: string): string {
  if (fs.existsSync(target)) return target;
  const origin = URL.canParse(target) ? new URL(target).origin : 'null';
  return origin === 'null' ? 'the URL or file' : origin;
}

export function openTarget(target: string): Promise<void> {
  const command = process.platform === 'darwin' ? 'open' : process.platform === 'linux' ? 'xdg-open' : undefined;
  if (!command) throw new Error(`Opening targets is unsupported on ${process.platform}.`);

  return new Promise((resolve, reject) => {
    const child = childProcess.spawn(command, [target], { detached: true, stdio: 'ignore' });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}
