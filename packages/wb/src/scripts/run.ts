import { spawnAsync } from '@willbooster/shared-lib-node/src';
import type { SpawnAsyncOptions, SpawnAsyncReturns } from '@willbooster/shared-lib-node/src';
import type { ArgumentsCamelCase, InferredOptionTypes } from 'yargs';

import type { Project } from '../project.js';
import type { sharedOptionsBuilder } from '../sharedOptionsBuilder.js';
import { colorize } from '../utils/colorize.js';
import { runWithConcurrencyLimit } from '../utils/concurrencyLimit.js';
import { trackDescendants } from '../utils/leftoverProcesses.js';
import { isCapturingVerificationOutput } from '../utils/verificationOutput.js';

interface Options {
  ci?: boolean;
  /** Replaces `project.env` as the environment of the script. */
  env?: Record<string, string | undefined>;
  exitIfFailed?: boolean;
  /** Kill the processes the script started that are still running when it exits. */
  killLeftoverProcesses?: boolean;
  onSignal?: (signal: NodeJS.Signals | null) => void;
  omitSilentStart?: boolean;
  preserveColor?: boolean;
  processSilentOutput?: (output: string) => string;
  printRawOutput?: boolean;
  printSilentOutputOnFailureOnly?: boolean;
  silentProgressIntervalMs?: number;
  silentSuccessMessage?: string;
  timeout?: number;
}

const defaultOptions: Options = {
  exitIfFailed: true,
};

export interface BufferedRunResult {
  exitCode: number;
  output: string;
}

export async function runWithSpawn(
  script: string,
  project: Project,
  argv: Partial<ArgumentsCamelCase<InferredOptionTypes<typeof sharedOptionsBuilder>>> & { silent?: boolean },
  opts: Options = defaultOptions
): Promise<number> {
  const normalizedScript = normalizeScript(script, project);
  const captureOutput = isCapturingVerificationOutput();
  if (!(argv.silent && opts.omitSilentStart && !argv.dryRun)) {
    printStart(normalizedScript.printable, project, argv.silent ? 'Command' : 'Start');
  }
  if (argv.verbose) {
    printStart(normalizedScript.runnable, project, 'Start (raw)', true);
  }
  if (argv.dryRun) {
    if (!argv.silent) printSkippedByDryRun(normalizedScript.printable);
    return 0;
  }

  const shouldProcessSilentOutput = Boolean(
    !captureOutput && argv.silent && (opts.processSilentOutput ?? opts.printSilentOutputOnFailureOnly)
  );
  let wroteSilentProgress = false;
  const progressTimer =
    argv.silent && opts.silentProgressIntervalMs
      ? setInterval(() => {
          process.stdout.write('.');
          wroteSilentProgress = true;
        }, opts.silentProgressIntervalMs)
      : undefined;
  const printingOutput = captureOutput || (argv.silent && !shouldProcessSilentOutput);
  let killingLeftovers: Promise<string[]> | undefined;
  const ret = await spawnAsync(normalizedScript.runnable, undefined, {
    cwd: project.dirPath,
    env: configureEnv(opts.env ?? project.env, {
      ...opts,
      preserveColor: opts.preserveColor ?? (captureOutput || argv.silent ? true : undefined),
    }),
    onSpawn: opts.killLeftoverProcesses
      ? (proc) => {
          const killLeftovers = trackDescendants(proc.pid!);
          // On `exit`, not `close`: a leftover process holding the script's output pipe delays `close`.
          proc.once('exit', () => {
            killingLeftovers = killLeftovers();
          });
        }
      : undefined,
    collectOutput: !captureOutput,
    shell: true,
    stdio: captureOutput ? ['inherit', 'pipe', 'pipe'] : argv.silent ? 'pipe' : 'inherit',
    timeout: opts.timeout,
    mergeOutAndError: shouldProcessSilentOutput,
    killOnExit: true,
    printingStdout: printingOutput,
    printingStderr: printingOutput,
    omitBlankLinesWhilePrinting: !captureOutput && argv.silent,
    verbose: argv.verbose,
  }).finally(() => {
    if (progressTimer) {
      clearInterval(progressTimer);
    }
  });
  const exitCode = ret.status ?? 1;
  if (wroteSilentProgress) {
    process.stdout.write('\n');
  }
  const leftovers = await killingLeftovers;
  if (leftovers?.length) {
    console.info(
      colorize('yellow', `Sent SIGTERM to ${leftovers.length} leftover process(es):\n${leftovers.join('\n')}`)
    );
  }
  if (shouldProcessSilentOutput) printSilentOutput(ret.stdout, exitCode, opts);
  if (argv.silent && exitCode === 0 && opts.silentSuccessMessage) {
    console.info(colorize('green', opts.silentSuccessMessage));
  }
  opts.onSignal?.(ret.signal);
  printFinishedAndExitIfNeeded(normalizedScript.printable, exitCode, opts, { silentSuccess: argv.silent });
  return exitCode;
}

function printSilentOutput(stdout: string, exitCode: number, opts: Options): void {
  if (opts.printSilentOutputOnFailureOnly && exitCode === 0) return;
  const output = (opts.processSilentOutput ? opts.processSilentOutput(stdout) : stdout).trim();
  if (output) {
    process.stdout.write(output);
    process.stdout.write('\n');
  }
}

export function runWithSpawnInParallel(
  script: string,
  project: Project,
  argv: Partial<ArgumentsCamelCase<InferredOptionTypes<typeof sharedOptionsBuilder>>>,
  opts: Options = defaultOptions
): Promise<number> {
  return runWithConcurrencyLimit(async () => {
    const normalizedScript = normalizeScript(script, project);
    const captureOutput = isCapturingVerificationOutput();
    printStart(normalizedScript.printable, project, 'Start (parallel)', true);
    if (argv.dryRun) {
      printStart(normalizedScript.printable, project, 'Started (log)');
      if (argv.verbose) {
        printStart(normalizedScript.runnable, project, 'Started (raw)', true);
      }
      printSkippedByDryRun(normalizedScript.printable);
      return 0;
    }

    const ret = await spawnWithMergedOutput(normalizedScript.runnable, project, argv, opts, {
      collectOutput: !captureOutput,
      stdio: captureOutput ? ['inherit', 'pipe', 'pipe'] : 'pipe',
    });
    printStart(normalizedScript.printable, project, 'Started (log)');
    if (argv.verbose) {
      printStart(normalizedScript.runnable, project, 'Started (raw)', true);
    }
    const out = ret.stdout.trim();
    if (out && !captureOutput && !opts.printRawOutput) {
      process.stdout.write(out);
      process.stdout.write('\n');
    }
    printFinishedAndExitIfNeeded(normalizedScript.printable, ret.status, opts);
    return ret.status ?? 1;
  });
}

export function runWithSpawnInParallelBuffered(
  script: string,
  project: Project,
  argv: Partial<ArgumentsCamelCase<InferredOptionTypes<typeof sharedOptionsBuilder>>>,
  opts: Options = defaultOptions
): Promise<BufferedRunResult> {
  return runWithConcurrencyLimit(async () => {
    const normalizedScript = normalizeScript(script, project);
    if (argv.dryRun) {
      return {
        exitCode: 0,
        output: '',
      };
    }

    const ret = await spawnWithMergedOutput(normalizedScript.runnable, project, argv, opts, { stdio: 'pipe' });
    return {
      exitCode: ret.status ?? 1,
      output: ret.stdout,
    };
  });
}

async function spawnWithMergedOutput(
  runnableScript: string,
  project: Project,
  argv: { verbose?: boolean },
  opts: Options,
  spawnOptions: Pick<SpawnAsyncOptions, 'collectOutput' | 'stdio'>
): Promise<SpawnAsyncReturns> {
  const printing = isCapturingVerificationOutput() || opts.printRawOutput;
  const ret = await spawnAsync(runnableScript, undefined, {
    cwd: project.dirPath,
    env: configureEnv(opts.env ?? project.env, { ...opts, preserveColor: opts.preserveColor ?? true }),
    shell: true,
    timeout: opts.timeout,
    mergeOutAndError: true,
    killOnExit: true,
    printingStdout: printing,
    printingStderr: printing,
    verbose: argv.verbose,
    ...spawnOptions,
  });
  opts.onSignal?.(ret.signal);
  return ret;
}

/**
 * Replace capitalized commands (e.g., YARN, PRISMA, BUN) with suitable commands.
 */
export function normalizeScript(script: string, project: Project): { printable: string; runnable: string } {
  // No `--bun`: its node->bun PATH shim leaks into every child process and breaks tools requiring
  // real Node.js (Playwright, cf, vinext).
  const projectPackageManagerWithRun = project.usesBunPackageManager ? 'bun run' : 'yarn';
  let newScript = script
    .replaceAll('\n', '')
    .replaceAll(/\s\s+/g, ' ')
    .replaceAll(/PRISMA generate(?!\s+--no-hints)(?=\s|$)/gu, 'PRISMA generate --no-hints')
    .replaceAll('PRISMA ', 'YARN prisma ')
    .replaceAll('BUN run ', project.usesBunPackageManager ? `${projectPackageManagerWithRun} ` : 'YARN run ')
    .replaceAll('BUN ', project.usesBunPackageManager ? `${projectPackageManagerWithRun} ` : 'YARN ')
    // Avoid replacing `YARN run` with `run` by replacing `YARN` with `(yarn|bun) run`.
    .replaceAll('YARN run ', project.usesBunPackageManager ? `${projectPackageManagerWithRun} ` : 'yarn run ');
  if (project.usesBunPackageManager) {
    newScript = newScript
      .replaceAll('YARN build-ts run', 'bun run')
      .replaceAll('bun run bun run', 'bun run')
      // Because bun can run src/index.ts directly.
      .replaceAll('dist/index.js', 'src/index.ts');
  }
  newScript = newScript.trim();
  const printableScript = newScript.replaceAll('YARN ', `${projectPackageManagerWithRun} `);
  const runnableScript = newScript
    // Keep Playwright as a package-manager command instead of resolving it through node_modules/.bin.
    .replaceAll('YARN playwright ', `${projectPackageManagerWithRun} playwright `)
    .replaceAll('YARN ', !project.usesBunPackageManager && project.binExists ? '' : `${projectPackageManagerWithRun} `);
  return {
    printable: `${projectPackageManagerWithRun} dotenv -- ${printableScript}`,
    runnable: runnableScript,
  };
}

export function printStart(normalizedScript: string, project: Project, prefix = 'Start', weak = false): void {
  console.info(
    '\n' +
      colorize(weak ? 'gray' : 'cyan', `${colorize('bold', `${prefix}:`)} ${normalizedScript}`) +
      colorize('gray', ` at ${project.dirPath}`)
  );
}

export function printSkippedByDryRun(script: string): void {
  console.info(colorize('yellow', `${colorize('bold', 'Skipped (dry run):')} ${script}`));
}

export function printFinishedAndExitIfNeeded(
  script: string,
  exitCode: number | null,
  opts: Omit<Options, 'timeout'>,
  printOptions: { silentSuccess?: boolean } = {}
): void {
  if (exitCode === 0) {
    if (printOptions.silentSuccess) return;
    console.info(colorize('green', `${colorize('bold', 'Finished:')} ${script}`));
  } else {
    console.info(colorize('red', `${colorize('bold', `Failed (exit code ${exitCode}): `)} ${script}`));
    if (opts.exitIfFailed !== false) {
      process.exit(exitCode ?? 1);
    }
  }
}

export function configureEnv(
  env: Record<string, string | undefined>,
  opts: Options
): Record<string, string | undefined> {
  const newEnv = { ...env };
  if (opts.ci) {
    newEnv.CI = '1';
  }
  configureColorEnv(newEnv, opts.preserveColor);
  return newEnv;
}

/**
 * Configures child-process color environment variables for wb-managed output.
 *
 * @param env The child-process environment to mutate.
 * @param preserveColor Whether wb should preserve colors for output that it captures and reprints to an interactive TTY.
 */
function configureColorEnv(env: Record<string, string | undefined>, preserveColor?: boolean): void {
  if (env.NO_COLOR !== undefined || preserveColor === false) {
    // NO_COLOR and preserveColor=false are explicit no-color choices, so inherited FORCE_COLOR must not leak through.
    delete env.FORCE_COLOR;
  } else if (preserveColor && process.stdout.isTTY) {
    env.FORCE_COLOR ||= '3';
  }
}
