import { constants } from 'node:os';

import { defineCommand } from '@willbooster/args';
import { treeKill } from '@willbooster/shared-lib-node/src';
import { getErrorMessage } from '@willbooster/shared-lib/src';

import { sharedOptions } from '../sharedOptions.js';

const positionals = {
  pid: {
    description: 'The process ID to kill.',
    type: 'number',
    required: true,
  },
  signal: {
    description: 'Signal to send to the process tree.',
    type: 'string',
    named: true,
    default: 'SIGTERM',
  },
} as const;

export const treeKillCommand = defineCommand({
  name: 'tree-kill',
  description: 'Kill the given process and all descendants',
  options: sharedOptions,
  positionals,
  run(argv) {
    try {
      const signal = argv.signal as NodeJS.Signals;
      if (!(signal in constants.signals)) {
        throw new Error(`Invalid signal: ${signal}`);
      }
      treeKill(argv.pid, signal);
    } catch (error) {
      console.error(getErrorMessage(error));
      process.exit(1);
    }
  },
});
