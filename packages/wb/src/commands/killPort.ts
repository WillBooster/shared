import { defineCommand } from '@willbooster/args';
import { getErrorMessage } from '@willbooster/shared-lib/src';

import { sharedOptions } from '../sharedOptions.js';
import { colorize } from '../utils/colorize.js';
import { killListeningProcessesByPort } from '../utils/process.js';

const positionals = {
  ports: {
    required: true,
    variadic: true,
    description: 'TCP ports to free',
    type: 'string',
  },
} as const;

export const killPortCommand = defineCommand({
  name: 'kill-port',
  description: 'Kill the processes listening on the given TCP ports',
  options: sharedOptions,
  positionals,
  run(argv) {
    try {
      killPorts(argv.ports, argv.dryRun);
    } catch (error) {
      console.error(colorize('red', getErrorMessage(error)));
      process.exit(1);
    }
  },
});

export function killPorts(ports: string[], dryRun?: boolean): void {
  // Parse every port before killing any, so an invalid argument frees no port at all.
  const parsedPorts = ports.map(parsePort);
  if (dryRun) {
    console.info(colorize('cyan', `Would kill the processes listening on the ports: ${parsedPorts.join(', ')}`));
    return;
  }
  for (const port of parsedPorts) {
    console.info(`Killing the port: ${port}`);
    killListeningProcessesByPort(port);
  }
}

function parsePort(port: string): number {
  const parsedPort = Number(port);
  if (!Number.isInteger(parsedPort) || parsedPort <= 0 || parsedPort > 65_535) {
    throw new Error(`Invalid port: ${port}`);
  }
  return parsedPort;
}
