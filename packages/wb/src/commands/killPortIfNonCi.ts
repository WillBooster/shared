import { defineCommand } from '@willbooster/args';

import { findSelfProjectOrExit } from '../project.js';
import { type SharedArgs, sharedOptions } from '../sharedOptions.js';
import { isCI } from '../utils/ci.js';
import { colorize } from '../utils/colorize.js';
import { computePreferredPort } from '../utils/port.js';
import { killListeningProcessesByPort } from '../utils/process.js';

export const killPortIfNonCiCommand = defineCommand({
  name: 'kill-port-if-non-ci',
  description: 'Kill the process on the PORT environment variable (or the auto-selection preferred port) if non-CI.',
  options: sharedOptions,
  async run(argv) {
    await killPortIfNonCi(argv);
  },
});

export async function killPortIfNonCi(argv: SharedArgs): Promise<void> {
  const project = findSelfProjectOrExit(argv);

  if (isCI(project.env.CI)) {
    console.info(`Skip killing port due to CI: ${project.env.CI}`);
    return;
  }

  const portEnv = project.env.PORT;
  // Without a configured PORT (matching ensurePort's falsy check, so an empty value counts too),
  // reclaim the deterministic preferred port ensurePort starts its search from, so a leftover
  // server (e.g. after SIGKILL) cannot shift the auto-selected URL.
  const port = portEnv ? Number(portEnv) : computePreferredPort(project);
  if (!Number.isInteger(port) || port <= 0) {
    console.error(colorize('red', `PORT environment variable is invalid: ${portEnv}`));
    process.exit(1);
  }

  console.info(`Killing the port: ${port}`);
  try {
    killListeningProcessesByPort(port);
  } catch {
    // do nothing
  }
}
