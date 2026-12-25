import childProcess from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';

import { readEnvironmentVariables, spawnAsync } from '@willbooster/shared-lib-node/src';
import type { EnvReaderOptions } from '@willbooster/shared-lib-node/src';
import chalk from 'chalk';
import type { ArgumentsCamelCase, Argv, CommandModule, InferredOptionTypes } from 'yargs';

import type { Project } from '../project.js';
import { findSelfProjectOrExit } from '../project.js';
import type { sharedOptionsBuilder } from '../sharedOptionsBuilder.js';
import { selectFnoxSourcedKeys } from '../utils/envSources.js';
import { exitWithError } from '../utils/exit.js';

// Railway injects its own system variables and platform-managed values; never mirror those back,
// and skip local-only keys. App variables (including DATABASE_URL, PORT) stay eligible because
// fnox is the source of truth — a repo that must NOT own a value (e.g. a Railway reference
// variable pointing at a linked database service) simply keeps it out of fnox.
const NON_RAILWAY_KEYS = new Set(['CI']);
const NON_RAILWAY_KEY_PREFIXES = ['RAILWAY_', 'NIXPACKS_'];

export function isNonRailwayKey(key: string): boolean {
  return NON_RAILWAY_KEYS.has(key) || NON_RAILWAY_KEY_PREFIXES.some((prefix) => key.startsWith(prefix));
}

/**
 * Pick the variables to push to Railway from a resolved environment: drop empty/undefined values
 * (so a `KEY=` placeholder never blanks a real Railway variable) and Railway-managed keys, sorted
 * for a stable command and log line.
 */
export function selectRailwayVariables(envVars: Record<string, string | undefined>): [string, string][] {
  return Object.entries(envVars)
    .filter((entry): entry is [string, string] => {
      const [key, value] = entry;
      return typeof value === 'string' && value !== '' && !isNonRailwayKey(key);
    })
    .toSorted(([a], [b]) => a.localeCompare(b));
}

const builder = {} as const;

type RailwayEnvCommandOptions = InferredOptionTypes<typeof builder & typeof sharedOptionsBuilder>;
type RailwayEnvCommandArgv = ArgumentsCamelCase<RailwayEnvCommandOptions>;

export const railwayEnvCommand: CommandModule<unknown, RailwayEnvCommandOptions> = {
  command: 'railway-env',
  describe:
    'Sync the environment variables declared for the current WB_ENV (resolved from fnox) to the Railway service, keeping fnox the single source of truth. Railway-managed keys (RAILWAY_*, NIXPACKS_*, CI) are never pushed.',
  builder: (yargs) => yargs as unknown as Argv<RailwayEnvCommandOptions>,
  async handler(argv: RailwayEnvCommandArgv) {
    const project = findSelfProjectOrExit(argv);
    const envName = project.env.WB_ENV;
    if (!envName || envName === 'development' || envName === 'test') {
      console.error(
        chalk.red(`WB_ENV must name a deploy environment (e.g. staging or production), but is ${envName}.`)
      );
      process.exit(1);
    }

    const entries = resolveRailwayVariables(argv, project);
    if (entries.length === 0) {
      console.info(chalk.yellow('No environment variables to sync to Railway.'));
      return;
    }

    if (argv.dryRun) {
      console.info(
        chalk.cyan(
          `Would sync ${entries.length} variable(s) to Railway (${envName}): ${entries.map(([key]) => key).join(', ')}`
        )
      );
      return;
    }

    // The Railway CLI reads auth (RAILWAY_API_TOKEN) and defaults from the environment; pass the
    // project/service/environment explicitly when available so the command works unattended in CI.
    const targetArgs: string[] = [];
    if (project.env.RAILWAY_PROJECT_ID) targetArgs.push(`--project=${project.env.RAILWAY_PROJECT_ID}`);
    if (project.env.RAILWAY_SERVICE_ID) targetArgs.push(`--service=${project.env.RAILWAY_SERVICE_ID}`);
    targetArgs.push(`--environment=${envName}`);
    await pushRailwayVariables([resolveRailwayCliPath(project)], targetArgs, entries, envName, {
      cwd: project.dirPath,
      env: project.env,
    });
  },
};

/** Set `entries` on a Railway service without redeploying it; exits on failure. */
export async function pushRailwayVariables(
  command: readonly [string, ...string[]],
  targetArgs: readonly string[],
  entries: readonly (readonly [string, string])[],
  envName: string,
  options: { cwd: string; env: NodeJS.ProcessEnv }
): Promise<void> {
  const [executable, ...commandArgs] = command;
  const keyNames = entries.map(([key]) => key).join(', ');
  // stdio: 'pipe' keeps the Railway CLI's stdout, a variable listing that echoes values, out of CI
  // logs: wb prints only key names plus the CLI's stderr, which carries its error.
  const ret = await spawnAsync(
    executable,
    [
      ...commandArgs,
      'variables',
      '--skip-deploys',
      ...targetArgs,
      ...entries.flatMap(([key, value]) => ['--set', `${key}=${value}`]),
    ],
    { ...options, stdio: 'pipe', killOnExit: true }
  );
  if (ret.status !== 0) {
    const detail = ret.stderr.trim();
    if (detail) console.error(detail);
    console.error(chalk.red(`Failed to sync environment variables to Railway (exit ${ret.status}). Keys: ${keyNames}`));
    process.exit(ret.status ?? 1);
  }
  console.info(chalk.green(`Synced ${entries.length} variable(s) to Railway (${envName}): ${keyNames}`));
}

/** The fnox-declared variables of the current WB_ENV to push to Railway, with their effective values. */
export function resolveRailwayVariables(argv: EnvReaderOptions, project: Project): [string, string][] {
  // Restrict to variables declared in the project's fnox sources; ignore process.env so
  // Railway's own injected variables never leak in. The effective values come from project.env
  // (fnox-resolved for WB_ENV).
  const [envVars, envSources] = readEnvironmentVariables(argv, project.dirPath, { ignoreProcessEnv: true });
  // `mise env` is reported as a pseudo-source that mixes in host/tool variables such as PATH and
  // CARGO_HOME; those must never be pushed to Railway, so keep only fnox-declared keys.
  const fnoxKeys = selectFnoxSourcedKeys(envSources);
  for (const key of Object.keys(envVars)) {
    if (!fnoxKeys.has(key)) delete envVars[key];
  }
  // Exported environment variables win over configured values (matches wb deploy / gen-dev-vars).
  for (const key of Object.keys(envVars)) {
    const effectiveValue = project.env[key];
    if (effectiveValue !== undefined) envVars[key] = effectiveValue;
  }
  return selectRailwayVariables(envVars);
}

export function resolveRailwayCliPath(project: Project): string {
  // An installed npm package wins, because mise may also find a globally configured CLI of another version.
  try {
    const { resolve } = createRequire(path.join(project.dirPath, 'package.json'));
    return path.join(path.dirname(resolve('@railway/cli/package.json')), 'bin', 'railway');
  } catch {
    const ret = childProcess.spawnSync('mise', ['which', 'railway'], { cwd: project.dirPath, encoding: 'utf8' });
    if (ret.status === 0) return ret.stdout.trim();
    exitWithError(
      `Add "github:railwayapp/cli" to mise.toml and run \`mise install\` to use the Railway CLI: ${ret.error?.message ?? ret.stderr.trim()}`
    );
  }
}
