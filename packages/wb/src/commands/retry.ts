import { defineCommand } from '@willbooster/args';

import { findSelfProjectOrExit } from '../project.js';
import { runWithSpawn } from '../scripts/run.js';
import { sharedOptions } from '../sharedOptions.js';
import { colorize } from '../utils/colorize.js';

const options = {
  retry: {
    description: 'A maximum retry count',
    type: 'number',
    alias: 'r',
    default: 3,
  },
} as const;

const positionals = {
  command: {
    description: 'A command to retry with its arguments',
    type: 'string',
    variadic: true,
    secret: true,
  },
} as const;

export const retryCommand = defineCommand({
  name: 'retry',
  description: 'Retry the given command until it succeeds',
  options: { ...sharedOptions, ...options },
  positionals,
  async run(argv) {
    const project = findSelfProjectOrExit(argv);

    const command = argv.command.filter(Boolean).join(' ');
    let lastStatus = 0;
    for (let i = 0; i < argv.retry; i++) {
      if (i > 0) {
        console.info(`\n${colorize('yellow', `#${i} Retrying: ${command}`)}`);
      }
      // TODO: should we add single quotes around each argument?
      lastStatus = await runWithSpawn(command, project, argv, {
        exitIfFailed: false,
        onSignal: (signal) => {
          if (signal) {
            process.exit(1);
          }
        },
      });
      if (lastStatus === 0) return;
    }
    process.exit(lastStatus);
  },
});
