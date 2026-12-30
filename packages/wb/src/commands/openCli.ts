import childProcess from 'node:child_process';

import { getErrorMessage } from '@willbooster/shared-lib/src';
import type { Argv, CommandModule, InferredOptionTypes } from 'yargs';

import { colorize } from '../utils/colorize.js';

const argumentsBuilder = {
  target: {
    description: 'URL or file to open',
    type: 'string',
  },
} as const;

const optionalBuilder = {
  optional: {
    description: 'Continue when the default application cannot be opened',
    type: 'boolean',
  },
} as const;

export const openCliCommand: CommandModule<
  unknown,
  InferredOptionTypes<typeof argumentsBuilder & typeof optionalBuilder>
> = {
  command: 'open-cli <target>',
  describe: 'Open a URL or file in its default application',
  builder: (yargs: Argv<unknown>) =>
    yargs.options(optionalBuilder).positional('target', argumentsBuilder.target) as Argv<
      InferredOptionTypes<typeof argumentsBuilder & typeof optionalBuilder>
    >,
  async handler(argv) {
    try {
      if (!argv.target) throw new Error('A URL or file is required.');
      await openTarget(argv.target);
    } catch (error) {
      if (argv.optional && argv.target) {
        console.warn(colorize('yellow', `Could not open ${argv.target}: ${getErrorMessage(error)}. Open it manually.`));
        return;
      }
      console.error(colorize('red', getErrorMessage(error)));
      process.exit(1);
    }
  },
};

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
