import path from 'node:path';

import type { ArgumentsCamelCase, Argv, CommandModule, InferredOptionTypes } from 'yargs';

import type { FoundProjects, Project } from '../project.js';
import { findDescendantProjects, findRootAndSelfProjects, findSelfProject } from '../project.js';
import type { sharedOptionsBuilder } from '../sharedOptionsBuilder.js';
import { normalizeBunLockfile } from '../utils/bunLockfile.js';
import { colorize } from '../utils/colorize.js';
import { PackageCommandError, printCommand, runPackageCommand } from '../utils/packageCommand.js';
import { buildShellCommand } from '../utils/shell.js';
import { startVerificationOutput } from '../utils/verificationOutput.js';
import { buildWordingCheckCommand, checkWording, findChangedMarkdownFiles } from '../utils/wordingCheck.js';
import { checkCodeGaugeForVerify, printCodeGaugeCommandsForVerify } from './codeGauge.js';
import { buildLintCommand, lint, type LintCommandArgv } from './lint.js';
import { checkSlidevDecks, findSlidevDecks } from './slidevCheck.js';
import {
  describeTestSelection,
  test,
  testArgumentsBuilder,
  type TestCommandArgv,
  testSelectionOptions,
  withDefaultTestCascadeEnv,
} from './test.js';
import { buildTypeCheckCommands, typeCheck, type TypeCheckCommandArgv } from './typecheck.js';

const builder = {
  ...testSelectionOptions,
  full: {
    type: 'boolean',
    default: false,
    describe: 'Run tests after verifying project code',
  },
} as const;

type VerifyCodeCommandOptions = InferredOptionTypes<
  typeof builder & typeof sharedOptionsBuilder & typeof testArgumentsBuilder
>;
type VerifyCodeCommandArgv = ArgumentsCamelCase<VerifyCodeCommandOptions>;

/** A completed `wb verify` step, recorded so the final summary can prove every step actually ran. */
interface VerifyStep {
  /**
   * A short description of what the step ran, e.g. `bun check`. Aggregated across the descendant
   * projects, so ` + ` means each tool ran somewhere, not that one command ran them all. Omitted when
   * nothing beyond the step name describes it.
   */
  detail?: string;
  durationMs: number;
  name: string;
}

interface VerificationProgress {
  /** Shown after the recap: a successful step's own output is only saved to the log. */
  codeGaugeReport?: string;
  steps: VerifyStep[];
  reporter?: ReturnType<typeof startVerificationOutput>;
}

export const verifyCodeCommand: CommandModule<unknown, VerifyCodeCommandOptions> = {
  command: 'verify [targets...]',
  describe: 'Verify project code',
  builder: (yargs: Argv<unknown>): Argv<VerifyCodeCommandOptions> =>
    yargs
      .parserConfiguration({ 'populate--': true })
      .options(builder)
      .positional('targets', testArgumentsBuilder.targets)
      .check((argv) => {
        if (Array.isArray(argv['--']) && argv['--'].length > 0) {
          throw new Error(
            'wb verify does not forward arguments after --. Pass test paths and --grep before it, or use wb test.'
          );
        }
        if (!argv.full && (argv.targets?.length || argv.grep !== undefined)) {
          throw new Error('Test targets and --grep require --full. Use wb test to run only tests.');
        }
        return true;
      }) as Argv<VerifyCodeCommandOptions>,
  async handler(argv) {
    const projects = findRootAndSelfProjects(argv, false);
    if (!projects) {
      console.error(colorize('red', 'No project found.'));
      process.exit(1);
    }

    const steps: VerifyStep[] = [];
    const reporter = argv.dryRun
      ? undefined
      : startVerificationOutput(path.join(projects.self.dirPath, '.wb', argv.full ? 'verify-full.log' : 'verify.log'));
    const progress: VerificationProgress = { steps, reporter };
    let exitCode = 0;
    try {
      await verifyCode(projects, argv, progress);
      if (argv.full) await verifyFully(projects.self, argv, progress);
      reporter?.succeed();
      printVerifySummary(steps, Boolean(argv.dryRun));
      printCodeGaugeReport(progress);
    } catch (error) {
      if (!(error instanceof PackageCommandError)) console.error(error);
      exitCode = error instanceof PackageCommandError ? error.exitCode : 1;
      process.exitCode = exitCode;
    } finally {
      await reporter?.finish(exitCode);
      // After the failure report, so the code-gauge report does not take lines of the failed step's excerpt.
      if (exitCode !== 0) printCodeGaugeReport(progress);
    }
  },
};

async function verifyCode(
  { root, self: project }: Omit<FoundProjects, 'descendants'>,
  argv: VerifyCodeCommandArgv,
  progress: VerificationProgress
): Promise<void> {
  const installCommand = `${project.packageManagerCommand} install`;
  // `allowFailure` so a failed install still reaches the normalization below: bun rewrites the
  // lockfile before running lifecycle scripts, so a script failure would otherwise leave Guard
  // URLs in the working tree. The failure is reported and exits exactly as runPackageCommand would.
  await runStep(progress, { detail: installCommand, name: 'install' }, async () => {
    const exitCode = await runPackageCommand(installCommand, project, argv, { allowFailure: true });
    if (!argv.dryRun) normalizeBunLockfile(project.rootDirPath);
    if (exitCode !== 0) {
      console.info(colorize('red', `${colorize('bold', `Failed (exit code ${exitCode}):`)} ${installCommand}`));
      throw new PackageCommandError(exitCode);
    }
  });
  if (project.packageJson.scripts?.['gen-code']) {
    const genCodeCommand = `${project.packageManagerCommand} gen-code`;
    await runStep(progress, { detail: genCodeCommand, name: 'gen-code' }, () =>
      runPackageCommand(genCodeCommand, project, argv)
    );
  }
  // Resolved after `gen-code` so a generated `src` directory is already there for `hasSourceCode`,
  // which is an existsSync check, and reused by both step details below. The project factories
  // share instances per (directory, loadEnv, env-relevant argv), so `typecheck` reuses this very
  // graph while `lint` (which adds --silent) resolves its own.
  const stepDetails = await buildStepDetails(argv);
  // `lint --fix --format` prints nothing on success, so without the step summary a passing `verify`
  // looks like it never linted at all — and it silently rewrote the working tree while at it.
  await runStep(progress, { detail: stepDetails.cleanup, name: 'cleanup' }, () =>
    runInProcessCommand('cleanup', () =>
      lint({
        ...argv,
        _: ['lint'],
        fix: true,
        format: true,
        silent: true,
      } as unknown as LintCommandArgv)
    )
  );
  // Lint ignores files such as generated declarations that the compiler still checks.
  await runStep(progress, { detail: stepDetails.typecheck, name: 'typecheck' }, () =>
    runInProcessCommand('typecheck', () => typeCheck({ ...argv, _: ['typecheck'] } as unknown as TypeCheckCommandArgv))
  );
  await runStep(progress, { detail: 'code-gauge check', name: 'code-gauge' }, () =>
    runInProcessCommand('code-gauge', async () => {
      if (argv.dryRun) {
        printCodeGaugeCommandsForVerify(project);
        return 0;
      }
      progress.codeGaugeReport = await checkCodeGaugeForVerify(project);
      return 0;
    })
  );
  await verifyWording(project, root.dirPath, argv, progress);
}

/** Fails on the unnatural Japanese in changed Markdown files, and is no step where the check cannot run. */
async function verifyWording(
  project: Project,
  rootDirPath: string,
  argv: VerifyCodeCommandArgv,
  progress: VerificationProgress
): Promise<void> {
  const files = await findChangedMarkdownFiles(project, rootDirPath);
  if (files.length === 0) return;

  const step = { detail: `${files.length} changed Markdown file(s)`, name: 'check-wording' };
  if (argv.dryRun) {
    await runStep(progress, step, async () => {
      printCommand(buildShellCommand(buildWordingCheckCommand(files)), project.dirPath);
    });
    return;
  }
  progress.reporter?.startStep(step.name);
  const startedAt = Date.now();
  const isNatural = await checkWording(project, files);
  if (isNatural === false) {
    console.info(colorize('red', `${colorize('bold', 'Failed:')} ${step.name}`));
    throw new PackageCommandError(1);
  }
  if (isNatural) progress.steps.push({ ...step, durationMs: Date.now() - startedAt });
  progress.reporter?.startStep();
}

async function verifyFully(
  project: Project,
  argv: VerifyCodeCommandArgv,
  progress: VerificationProgress
): Promise<void> {
  const deckPaths = await findSlidevDecks(project);
  if (deckPaths.length > 0) {
    await runStep(progress, { detail: deckPaths.join(' '), name: 'slidev-check' }, () =>
      runInProcessCommand('slidev-check', () => checkSlidevDecks(project, deckPaths, argv))
    );
  }
  const detail = argv.grep !== undefined ? describeTestSelection(argv.grep, !argv.targets?.length) : undefined;
  await runStep(progress, { name: 'test', detail }, () => runProjectTest(project, argv));
}

async function runProjectTest(project: Project, argv: VerifyCodeCommandArgv): Promise<void> {
  const testArgv = withDefaultTestCascadeEnv({
    ...argv,
    _: ['test'],
    e2e: 'headless',
    silent: false,
  } as unknown as TestCommandArgv);
  const exitCode = await test(testArgv, { exitIfFailed: false });
  if (exitCode === 0) return;

  if (!project.packageJson.scripts?.['db-reset']) {
    console.info(colorize('red', `${colorize('bold', `Failed (exit code ${exitCode}):`)} test`));
    throw new PackageCommandError(exitCode);
  }

  console.info(
    colorize(
      'yellow',
      'Tests failed. This project defines "db-reset", so wb will reset the database once and retry tests.'
    )
  );
  await runPackageCommand(`${project.packageManagerCommand} db-reset`, findTestProject(project, testArgv), testArgv);

  const retryExitCode = await test(testArgv, { exitIfFailed: false });
  if (retryExitCode !== 0) {
    console.info(
      colorize('red', `${colorize('bold', `Failed (exit code ${retryExitCode}):`)} test after db-reset retry`)
    );
    throw new PackageCommandError(retryExitCode);
  }
  console.info(colorize('green', 'Tests passed after db-reset retry.'));
}

function findTestProject(project: Project, argv: TestCommandArgv): Project {
  const testProject = findSelfProject(argv, true, project.dirPath);
  if (!testProject) {
    throw new Error(`Project not found: ${project.dirPath}`);
  }
  return testProject;
}

async function buildStepDetails(argv: VerifyCodeCommandArgv): Promise<{ cleanup: string; typecheck?: string }> {
  const cleanup = 'lint --fix --format';
  // Deliberately resolved with no explicit dirPath, exactly as `lint` (lint.ts) and `typeCheck`
  // (typecheck.ts) resolve theirs, so the labels always describe the very project set those commands
  // process. Threading a dirPath in — the self project's, say — would let the two diverge, which is
  // the drift this function exists to prevent.
  const projects = await findDescendantProjects(argv, false);
  if (!projects) return { cleanup };

  // Asks the real builders what they would run rather than restating their conditions, so a change
  // to either command cannot leave these labels describing something it stopped doing.
  const runsTypeAwareLint = projects.descendants.some((project) =>
    buildLintCommand(project, { fix: true, format: true })?.includes('--type-aware')
  );
  const typeCheckCommands = [
    ...new Set(
      projects.descendants.flatMap((project) =>
        buildTypeCheckCommands(project, projects.descendants).map(toDisplayCommand)
      )
    ),
  ];
  return {
    cleanup: runsTypeAwareLint ? `${cleanup} (bun lint --no-script --type-aware --type-check)` : cleanup,
    typecheck: typeCheckCommands.length > 0 ? typeCheckCommands.join(' + ') : undefined,
  };
}

/**
 * Drops the package-manager placeholder `runWithSpawn` expands and the targets of a workspace
 * root's lint run, leaving the tool call to show.
 */
function toDisplayCommand(command: string): string {
  return command.replace(/^(?:BUN|YARN) /u, '').replace(/ \.(?: --ignore-pattern \S+)*$/u, '');
}

/** Times completed steps for the final summary; failed steps propagate their error. */
async function runStep<T>(
  progress: VerificationProgress,
  step: Omit<VerifyStep, 'durationMs'>,
  run: () => Promise<T>
): Promise<T> {
  progress.reporter?.startStep(step.name);
  const startedAt = Date.now();
  const result = await run();
  progress.steps.push({ ...step, durationMs: Date.now() - startedAt });
  progress.reporter?.startStep();
  return result;
}

/**
 * Runs a step that succeeds silently: the recap is the single place a successful step is announced,
 * so wrapper `Start`/`Finished` lines would only repeat it. Failures still report before exiting.
 */
async function runInProcessCommand(commandName: string, command: () => Promise<number | undefined>): Promise<number> {
  const exitCode = (await command()) ?? 0;
  if (exitCode !== 0) {
    console.info(colorize('red', `${colorize('bold', `Failed (exit code ${exitCode}):`)} ${commandName}`));
    throw new PackageCommandError(exitCode);
  }
  return exitCode;
}

/**
 * Recaps every completed step.
 *
 * `wb verify` is primarily consumed by AI coding agents, and its per-command output is uneven: a
 * successful `cleanup` prints nothing at all while `typecheck` prints per-package progress. Reading
 * a passing run therefore gave no evidence that linting happened, so the recap lists each step that
 * ran, what it ran, and how long it took.
 */
function printVerifySummary(steps: VerifyStep[], dryRun: boolean): void {
  if (steps.length === 0) return;

  const nameWidth = Math.max(...steps.map((step) => step.name.length));
  // `--dry-run` skips command execution, so every step took no time and verified nothing: a green
  // "Verified" recap would claim exactly the work the flag suppressed. List what would run instead.
  if (dryRun) {
    console.info('\n' + colorize('cyan', colorize('bold', 'Dry run — nothing was executed. Steps that would run:')));
    for (const step of steps) {
      // Pad only when a detail follows, so a detail-less step does not emit trailing whitespace.
      console.info(
        `  - ${step.detail ? step.name.padEnd(nameWidth) + colorize('gray', `  ${step.detail}`) : step.name}`
      );
    }
    return;
  }

  const durations = steps.map((step) => formatStepDuration(step.durationMs));
  const durationWidth = Math.max(...durations.map((duration) => duration.length));
  const totalDurationMs = steps.reduce((total, step) => total + step.durationMs, 0);
  console.info('\n' + colorize('green', colorize('bold', `Verified in ${formatStepDuration(totalDurationMs)}:`)));
  for (const [index, step] of steps.entries()) {
    const duration = (durations[index] as string).padStart(durationWidth);
    const detail = step.detail ? `  ${step.detail}` : '';
    console.info(colorize('green', '  ✔ ') + step.name.padEnd(nameWidth) + colorize('gray', `  ${duration}${detail}`));
  }
}

function printCodeGaugeReport(progress: VerificationProgress): void {
  if (progress.codeGaugeReport) console.info(`\n${progress.codeGaugeReport}`);
}

/** Sub-minute steps keep one decimal so a fast step is not flattened to a misleading `0s`. */
function formatStepDuration(milliseconds: number): string {
  if (milliseconds < 60_000) {
    return `${(milliseconds / 1000).toFixed(1)}s`;
  }
  return formatElapsedTime(milliseconds);
}

function formatElapsedTime(milliseconds: number): string {
  const seconds = Math.round(milliseconds / 1000);
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;
  if (minutes === 0) {
    return `${remainingSeconds}s`;
  }
  return `${minutes}m ${remainingSeconds}s`;
}
