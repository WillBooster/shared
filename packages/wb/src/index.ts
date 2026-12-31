import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { defineCommand, runCli } from '@willbooster/args';
import {
  MissingFnoxProfileError,
  removeNpmAndYarnEnvironmentVariables,
  treeKill,
} from '@willbooster/shared-lib-node/src';
import { z } from 'zod';

import { buildIfNeededCommand } from './commands/buildIfNeeded.js';
import { checkEnvCommand } from './commands/checkEnv.js';
import { codeGaugeCommand } from './commands/codeGauge.js';
import { concurrentlyCommand } from './commands/concurrently.js';
import { deployCommand } from './commands/deploy.js';
import { dotenvCommand } from './commands/dotenv.js';
import { gcCommand } from './commands/gc.js';
import { genCodeCommand } from './commands/genCode.js';
import { genDevVarsCommand } from './commands/genDevVars.js';
import { genDockerEnvCommand } from './commands/genDockerEnv.js';
import { killPortCommand } from './commands/killPort.js';
import { killPortIfNonCiCommand } from './commands/killPortIfNonCi.js';
import { lintCommand } from './commands/lint.js';
import { maintenanceCommand } from './commands/maintenance.js';
import { openCliCommand } from './commands/openCli.js';
import { optimizeForDockerBuildCommand } from './commands/optimizeForDockerBuild.js';
import { prismaCommand } from './commands/prisma.js';
import { railwayEnvCommand } from './commands/railwayEnv.js';
import { releaseCommand } from './commands/release.js';
import { retryCommand } from './commands/retry.js';
import { runCommand } from './commands/run.js';
import { setupCommand } from './commands/setup.js';
import { setupPrivatePackagesCommand } from './commands/setupPrivatePackages.js';
import { slidevCheckCommand } from './commands/slidevCheck.js';
import { startCommand } from './commands/start.js';
import { testCommand } from './commands/test.js';
import { testOnCiCommand } from './commands/testOnCi.js';
import { treeKillCommand } from './commands/treeKill.js';
import { typeCheckCommand } from './commands/typecheck.js';
import { verifyCodeCommand } from './commands/verifyCode.js';
import { waitOnCommand } from './commands/waitOn.js';
import { startAutoGcIfDue } from './gc.js';
import { sharedOptions } from './sharedOptions.js';
import { colorize } from './utils/colorize.js';
import { readNearestPackageJson } from './utils/nearestPackageJson.js';

const wbCommand = defineCommand({
  name: 'wb',
  version: getVersion(),
  options: sharedOptions,
  detachedBooleans: true,
  commands: [
    verifyCodeCommand,
    buildIfNeededCommand,
    checkEnvCommand,
    codeGaugeCommand,
    concurrentlyCommand,
    deployCommand,
    dotenvCommand,
    gcCommand,
    genCodeCommand,
    genDevVarsCommand,
    genDockerEnvCommand,
    killPortCommand,
    killPortIfNonCiCommand,
    lintCommand,
    maintenanceCommand,
    openCliCommand,
    optimizeForDockerBuildCommand,
    prismaCommand,
    railwayEnvCommand,
    releaseCommand,
    retryCommand,
    runCommand,
    setupCommand,
    setupPrivatePackagesCommand,
    slidevCheckCommand,
    startCommand,
    testCommand,
    testOnCiCommand,
    treeKillCommand,
    typeCheckCommand,
    waitOnCommand,
  ],
  before({ workingDir }, context) {
    if (workingDir) {
      const dirPath = path.resolve(workingDir);
      process.chdir(dirPath);
    }

    // Warn only when a shim actually wins `node` resolution: oven/bun images append a harmless
    // /usr/local/bun-node-fallback-bin (node -> bun) at the END of PATH, so a PATH substring
    // check false-positives whenever a real node precedes it.
    const nodeOnPath = findFirstNodeOnPath();
    if (nodeOnPath && isBunNodeShim(nodeOnPath)) {
      // Not fixed up here: tools requiring real Node.js (Playwright, cf, vinext) may hang or
      // crash under the shim, and some fail silently, so surface the cause upfront.
      console.warn(
        `Warning: \`node\` on PATH is a Bun shim (${nodeOnPath}); ` +
          'run wb without `--bun` and remove `[run] bun` from bunfig.toml.'
      );
    }

    const command = context.path[0];
    // `dotenv` and `run` read BERRY_BIN_FOLDER before they remove these variables themselves.
    if (command !== 'run' && command !== 'dotenv') removeNpmAndYarnEnvironmentVariables(process.env);
    startAutoGcIfDue(command);
  },
});
try {
  await runCli(wbCommand);
} catch (error) {
  if (!(error instanceof MissingFnoxProfileError)) throw error;
  console.error(colorize('red', error.message));
  process.exit(1);
}

/** The first executable `node` on PATH, i.e. the one child processes will run. */
function findFirstNodeOnPath(): string | undefined {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;

    const nodePath = path.join(dir, 'node');
    try {
      fs.accessSync(nodePath, fs.constants.X_OK);
      // X_OK also passes for searchable directories, which execvp skips.
      if (fs.statSync(nodePath).isFile()) return nodePath;
    } catch {
      // Not present or not executable in this directory; keep searching.
    }
  }
  return undefined;
}

function isBunNodeShim(nodePath: string): boolean {
  // `bun --bun` and bunfig's `run.bun` prepend a bun-node-<version> directory whose `node` links
  // to bun, and oven/bun images symlink node -> bun in bun-node-fallback-bin, so the giveaway is
  // either a bun-node- path segment or a resolution to the bun binary itself.
  // Shims live directly in a bun-node-<version> directory, so check only the immediate parent
  // (relative PATH entries included): matching ancestors would false-positive on e.g. a real node
  // inside a bun-node-workspace checkout.
  if (path.basename(path.dirname(nodePath)).startsWith('bun-node-')) return true;
  try {
    return path.basename(fs.realpathSync(nodePath)) === 'bun';
  } catch {
    return false;
  }
}

function getVersion(): string {
  const { packageJson } = readNearestPackageJson(fileURLToPath(import.meta.url));
  return z.object({ version: z.string() }).parse(packageJson).version;
}

let shuttingDown = false;
for (const signal of ['SIGINT', 'SIGTERM', 'SIGQUIT']) {
  process.on(signal, () => {
    if (shuttingDown) return;

    shuttingDown = true;
    try {
      treeKill(process.pid);
    } catch (error) {
      console.warn(`Failed to treeKill(${process.pid}) during shutdown:`, error);
    }
    process.exit();
  });
}
