import fs from 'node:fs';
import path from 'node:path';

import { type Args, defineCommand } from '@willbooster/args';

import type { Project } from '../project.js';
import { findDescendantProjects } from '../project.js';
import { dockerScripts } from '../scripts/dockerScripts.js';
import type { BaseScripts } from '../scripts/execution/baseScripts.js';
import { findExplicitPlaywrightTargetIndexes } from '../scripts/execution/baseScripts.js';
import { selectScripts } from '../scripts/execution/selectScripts.js';
import { runWithSpawn } from '../scripts/run.js';
import type { scriptOptions } from '../scripts/scriptOptions.js';
import { toDevNull } from '../scripts/scriptOptions.js';
import { sharedOptions } from '../sharedOptions.js';
import { colorize } from '../utils/colorize.js';
import { isWithinEditDistance } from '../utils/editDistance.js';
import { ensurePort } from '../utils/port.js';
import { findTestStructureViolations, printTestStructureViolations } from '../utils/testStructure.js';

const ANSI_ESCAPE_CODE_REGEXP = new RegExp(`${String.fromCodePoint(27)}\\[[0-?]*[ -/]*[@-~]`, 'g');
const SIMILAR_TEST_OUTPUT_LOOKBACK_LINE_COUNT = 200;
const SIMILAR_TEST_OUTPUT_DISTANCE_RATIO = 0.05;

export const testSelectionOptions = {
  grep: {
    description: 'Run only tests whose names match this regular expression',
    type: 'string',
    once: true,
    parse(value: string): string {
      if (!value.trim()) throw new Error('--grep must not be empty.');
      new RegExp(value);
      return value;
    },
  },
} as const;

export const POST_TEST_SCRIPT_NAME = 'test/post';

const testOptions = {
  ...testSelectionOptions,
  e2e: {
    description:
      'How to run E2E tests (headed, headed-dev, debug, generate, and trace apply only to Next.js/Vite packages and exit 0 without running E2E otherwise; use headless)',
    type: 'string',
    choices: [
      'headless',
      'headless-dev',
      'headed',
      'headed-dev',
      'docker',
      'docker-debug',
      'debug',
      'generate',
      'trace',
    ],
    default: 'headless',
  },
  silent: {
    description: 'Reduce redundant outputs',
    type: 'boolean',
  },
  bail: {
    description: 'Stop tests after the first failure',
    type: 'boolean',
  },
  unitTimeout: {
    description: 'Timeout in milliseconds for the whole unit-test run of a package',
    type: 'number',
  },
} as const;

export const testPositionals = {
  targets: {
    variadic: true,
    description: 'Unit or E2E test target paths',
    type: 'string',
  },
} as const;

export type TestArgv = Partial<Args<typeof testOptions & typeof scriptOptions, typeof testPositionals>> & {
  allowNoTests?: boolean;
};

export type TestCommandArgv = Args<typeof testOptions & typeof sharedOptions, typeof testPositionals> & {
  commandDefaultWbEnv?: string;
  forwardedPlaywrightArgs?: string[];
};

interface TestRunOptions {
  exitIfFailed?: boolean;
}

export const testCommand = defineCommand({
  name: 'test',
  description: 'Test project',
  epilogue:
    "If you pass no arguments, it will run all tests. Use '--' to stop wb option parsing and forward the remaining arguments to the E2E runner in test-running modes (--e2e generate and trace do not pass them to Playwright): Playwright when configured (plain projects need webServer in playwright.config, otherwise the E2E phase is a no-op and you should run Playwright directly for E2E); without a Playwright config, the unit-test runner runs test/e2e/ and accepts only test paths and name filters (other flags skip E2E on plain apps, drop forwarded args on HTTP servers, or error with --grep). Any args after '--' (including with generate/trace) select the E2E phase, skipping test/post and skipping default unit tests unless explicit unit targets are passed (or, in test-running modes, a target-less --grep; --grep is rejected with --e2e generate/trace). Example: wb test --grep 'uploaded image asset'",
  doubleDash: 'separate',
  options: { ...sharedOptions, ...testOptions },
  positionals: testPositionals,
  async run(argv, { rest }) {
    process.exit(await test({ ...argv, forwardedPlaywrightArgs: [...rest] }));
  },
});

export async function test(argv: TestCommandArgv, options: TestRunOptions = {}): Promise<number> {
  if (argv.grep !== undefined && (argv.e2e === 'generate' || argv.e2e === 'trace')) {
    throw new Error('--grep cannot be used with --e2e generate or trace; these modes do not run E2E tests.');
  }
  const forwardedPlaywrightArgs = argv.forwardedPlaywrightArgs ?? [];
  if (
    argv.grep !== undefined &&
    forwardedPlaywrightArgs.some((arg) => /^(?:-[gt]|--(?:grep|test-name-pattern)(?:=|$))/.test(arg))
  ) {
    throw new Error('Use --grep before --, without another forwarded name filter.');
  }
  const isNameOnlySelection =
    argv.grep !== undefined &&
    !argv.targets?.length &&
    findExplicitPlaywrightTargetIndexes(forwardedPlaywrightArgs).length === 0;
  const testArgv = {
    ...withDefaultTestCascadeEnv(argv),
    allowNoTests: isNameOnlySelection,
  };
  const projects = await findDescendantProjects(testArgv);
  if (!projects) {
    console.error(colorize('red', 'No project found.'));
    return 1;
  }

  const testTargets = (testArgv.targets ?? []) as string[];
  const { shouldRunE2e, shouldRunUnit } = resolveTestExecutionTargets(testTargets, forwardedPlaywrightArgs);
  // The hook cannot be filtered, so a selection of paths, names, or Playwright options leaves it out.
  const shouldRunPost = testTargets.length === 0 && forwardedPlaywrightArgs.length === 0 && argv.grep === undefined;
  if (argv.grep !== undefined) console.info(describeTestSelection(argv.grep, isNameOnlySelection));

  for (const project of projects.descendants) {
    // Resolve the environment eagerly: withDefaultTestCascadeEnv forces the test cascade and
    // Project.completeAndValidateWbEnv falls back WB_ENV to that mode — but the env getter is
    // lazy, so a project with no runnable tests would otherwise skip the validation entirely.
    // oxlint-disable-next-line eslint/no-unused-expressions -- Reading the getter validates the environment.
    project.env;

    const scripts = selectScripts(project);

    console.info(`Running "test" for ${project.name} ...`);

    const structureViolations = findTestStructureViolations(project);
    if (structureViolations.length > 0) {
      printTestStructureViolations(project.name, structureViolations);
      return 1;
    }

    const defaultUnitTargets = getDefaultUnitTargets(project);
    const hasE2eTests = shouldRunE2e && fs.existsSync(path.join(project.dirPath, 'test', 'e2e'));
    if (hasE2eTests) scripts.validateTestSelection(project, testArgv, forwardedPlaywrightArgs);
    const explicitUnitTargets = testTargets.filter((target) => !isE2eTarget(target));
    const unitTargets = explicitUnitTargets.length > 0 ? explicitUnitTargets : defaultUnitTargets;
    if ((shouldRunUnit || isNameOnlySelection) && unitTargets !== false) {
      const unitArgv = { ...testArgv, targets: unitTargets };
      const exitCode = await runUnitTestCommand(scripts.testUnit(project, unitArgv), project, testArgv, {
        exitIfFailed: options.exitIfFailed,
        timeout: testArgv.unitTimeout,
      });
      if (exitCode !== 0) {
        return exitCode;
      }
    }
    if (hasE2eTests) {
      const exitCode = await runE2eTests(project, scripts, testArgv, testTargets, forwardedPlaywrightArgs, options);
      if (exitCode !== 0) return exitCode;
    }
  }
  if (!shouldRunPost) return 0;

  for (const project of projects.descendants) {
    if (!project.packageJson.scripts?.[POST_TEST_SCRIPT_NAME]) continue;

    console.info(`Running "${POST_TEST_SCRIPT_NAME}" for ${project.name} ...`);
    const exitCode = await runUnitTestCommand(`YARN run ${POST_TEST_SCRIPT_NAME}`, project, testArgv, {
      exitIfFailed: options.exitIfFailed,
      silentSuccessMessage: `"${POST_TEST_SCRIPT_NAME}" passed.`,
    });
    if (exitCode !== 0) return exitCode;
  }
  return 0;
}

async function runE2eTests(
  project: Project,
  scripts: BaseScripts,
  testArgv: TestCommandArgv,
  testTargets: string[],
  forwardedPlaywrightArgs: string[],
  options: TestRunOptions
): Promise<number> {
  const e2eTargets = testTargets.filter((target) => isE2eTarget(target));
  const e2eArgv = { ...testArgv, targets: e2eTargets.length > 0 ? e2eTargets : undefined };
  const buildE2eOptions = (
    additionalArgs?: string[]
  ): { playwrightArgs: string[]; forwardedPlaywrightArgs: string[] } => ({
    playwrightArgs: buildPlaywrightArgsForE2E(e2eTargets, forwardedPlaywrightArgs, additionalArgs),
    forwardedPlaywrightArgs,
  });

  // Playwright's output dedupe (for noisy server logs) would drop the near-identical failure
  // details of a unit-runner suite, so route those through the unit runner's output handling.
  // A skip-notice `echo` must stay on the default path: the unit runner's silent mode hides
  // successful output and would report the skipped suite as "E2E tests passed.".
  const runE2eTestCommand = (
    script: string,
    { exitIfFailed = options.exitIfFailed }: TestRunOptions = {}
  ): Promise<number> =>
    scripts.usesUnitRunnerForE2e(project) && !script.startsWith('echo ')
      ? runUnitTestCommand(script, project, testArgv, {
          exitIfFailed,
          silentSuccessMessage: 'E2E tests passed.',
        })
      : runTestCommand(script, project, testArgv, { exitIfFailed });
  const runInteractiveTestCommand = (script: string): Promise<number> =>
    runTestCommand(script, project, testArgv, { exitIfFailed: options.exitIfFailed });

  switch (testArgv.e2e) {
    case 'headless': {
      return runE2eTestCommand(await scripts.testE2EProduction(project, e2eArgv, buildE2eOptions()));
    }
    case 'headless-dev': {
      return runE2eTestCommand(await scripts.testE2EDev(project, e2eArgv, buildE2eOptions()));
    }
    case 'docker':
    case 'docker-debug': {
      return testOnDocker(
        project,
        e2eArgv,
        scripts,
        runE2eTestCommand,
        buildE2eOptions(testArgv.e2e === 'docker-debug' ? ['--debug'] : []).playwrightArgs,
        forwardedPlaywrightArgs,
        options
      );
    }
  }
  if (!project.packageJson.dependencies?.next && !project.packageJson.devDependencies?.vite) return 0;

  switch (testArgv.e2e) {
    case 'headed': {
      return runInteractiveTestCommand(
        await scripts.testE2EProduction(project, e2eArgv, buildE2eOptions(['--headed']))
      );
    }
    case 'headed-dev': {
      return runInteractiveTestCommand(await scripts.testE2EDev(project, e2eArgv, buildE2eOptions(['--headed'])));
    }
    case 'debug': {
      return runInteractiveTestCommand(await scripts.testE2EProduction(project, e2eArgv, buildE2eOptions(['--debug'])));
    }
    case 'generate': {
      // The codegen URL is built before testE2EProduction resolves the port, so resolve it here.
      await ensurePort(project);
      return runInteractiveTestCommand(
        await scripts.testE2EProduction(project, e2eArgv, {
          playwrightArgs: ['codegen', `http://localhost:${project.env.PORT}`],
        })
      );
    }
    case 'trace': {
      return runInteractiveTestCommand(`BUN playwright show-trace`);
    }
  }
  return 0;
}

export function describeTestSelection(grep: string, allowNoTests: boolean): string {
  const noMatchPolicy = allowNoTests ? 'empty suites allowed' : 'runner may pass with no matches';
  return `Name filter ${JSON.stringify(grep)} (${noMatchPolicy})`;
}

export function withDefaultTestCascadeEnv(argv: TestCommandArgv): TestCommandArgv {
  if (argv.cascadeEnv || argv.cascadeNodeEnv || argv.autoCascadeEnv === false) {
    // Explicit env flags keep their profile-selection semantics, but the spawned tests must still
    // run as `test` when the selected profile defines no WB_ENV (the pre-15 `||= 'test'` behavior).
    return { ...argv, commandDefaultWbEnv: 'test' };
  }
  return { ...argv, cascadeEnv: 'test' };
}

/**
 * Unit tests live only under `test/unit/`; `test/debug/` runs only when explicitly targeted. Both
 * vitest and `bun test` treat a bare `test` as a filename filter, which also matches e.g.
 * `src/foo.test.ts`, so the trailing slash that limits the target to the directory is required.
 */
export function getDefaultUnitTargets(project: Pick<Project, 'dirPath'>): string[] | false {
  return fs.existsSync(path.join(project.dirPath, 'test', 'unit')) ? ['./test/unit/'] : false;
}

async function testOnDocker(
  project: Project,
  argv: TestArgv,
  scripts: BaseScripts,
  runE2eTestCommand: (script: string, options?: TestRunOptions) => Promise<number>,
  playwrightArgs?: string[],
  forwardedPlaywrightArgs?: string[],
  options: TestRunOptions = {}
): Promise<number> {
  project.env.WB_DOCKER ||= '1';
  // Resolve the port before building the image so the host publish port, readiness checks, and
  // Playwright base URL agree from the start. Note the image itself bakes only fnox-declared
  // values, so a Docker-run profile must declare PORT (and NEXT_PUBLIC_BASE_URL where the app
  // needs it) instead of relying on the auto-derived values.
  await ensurePort(project);
  const buildExitCode = await runWithSpawn(`${scripts.buildDocker(project, 'test')}${toDevNull(argv)}`, project, argv, {
    exitIfFailed: options.exitIfFailed,
  });
  if (buildExitCode !== 0) {
    return buildExitCode;
  }
  // exitIfFailed stays false so the Docker container is always stopped below.
  const testExitCode = await runE2eTestCommand(
    await scripts.testE2EDocker(project, argv, {
      playwrightArgs,
      forwardedPlaywrightArgs,
    }),
    { exitIfFailed: false }
  );
  const stopExitCode = await runWithSpawn(dockerScripts.stop(project), project, argv, {
    exitIfFailed: options.exitIfFailed,
  });
  if (testExitCode !== 0) {
    return testExitCode;
  }
  return stopExitCode;
}

function runTestCommand(
  script: string,
  project: Project,
  argv: Parameters<typeof runWithSpawn>[2],
  options: Parameters<typeof runWithSpawn>[3] = {}
): Promise<number> {
  return runWithSpawn(script, project, argv, {
    killLeftoverProcesses: true,
    ...options,
    processSilentOutput: dedupeNoisyTestOutput,
  });
}

function runUnitTestCommand(
  script: string,
  project: Project,
  argv: Parameters<typeof runWithSpawn>[2],
  options: Parameters<typeof runWithSpawn>[3] = {}
): Promise<number> {
  return runWithSpawn(script, project, argv, {
    killLeftoverProcesses: true,
    omitSilentStart: true,
    printSilentOutputOnFailureOnly: true,
    silentProgressIntervalMs: 10_000,
    silentSuccessMessage: 'Unit tests passed.',
    ...options,
  });
}

function dedupeNoisyTestOutput(output: string): string {
  const recentPrintedLines: string[] = [];
  const recentPrintedLineSet = new Set<string>();
  const dedupedLines: string[] = [];
  for (const line of iterateLines(output)) {
    const normalizedLine = normalizeLineForSimilarity(line);
    if (recentPrintedLineSet.has(normalizedLine)) continue;
    if (recentPrintedLines.some((printedLine) => areLinesSimilar(printedLine, normalizedLine))) continue;

    pushRecentPrintedLine(recentPrintedLines, recentPrintedLineSet, normalizedLine);
    dedupedLines.push(line);
  }
  return dedupedLines.join('\n');
}

function* iterateLines(output: string): Generator<string> {
  let lineStartIndex = 0;
  while (lineStartIndex <= output.length) {
    const lineEndIndex = output.indexOf('\n', lineStartIndex);
    if (lineEndIndex === -1) {
      yield output.slice(lineStartIndex);
      return;
    }

    yield output.slice(lineStartIndex, lineEndIndex);
    lineStartIndex = lineEndIndex + 1;
  }
}

function pushRecentPrintedLine(lines: string[], lineSet: Set<string>, line: string): void {
  lines.push(line);
  lineSet.add(line);
  if (lines.length <= SIMILAR_TEST_OUTPUT_LOOKBACK_LINE_COUNT) return;

  const removedLine = lines.shift();
  if (removedLine !== undefined) {
    lineSet.delete(removedLine);
  }
}

function normalizeLineForSimilarity(line: string): string {
  return line
    .replaceAll(ANSI_ESCAPE_CODE_REGEXP, '')
    .trim()
    .replaceAll(/^(?:\[[^\]]+\]\s*)+/g, '')
    .replaceAll(/\(node:\d+\)/g, '(node:<number>)')
    .replaceAll(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, '<timestamp>')
    .replaceAll(/([?&]cache=)\d+/g, '$1<number>');
}

function areLinesSimilar(a: string, b: string): boolean {
  const maxLength = Math.max(a.length, b.length);
  if (maxLength === 0) return true;
  if (Math.abs(a.length - b.length) > maxLength * SIMILAR_TEST_OUTPUT_DISTANCE_RATIO) return false;

  return isWithinEditDistance(a, b, Math.floor(maxLength * SIMILAR_TEST_OUTPUT_DISTANCE_RATIO));
}

export function buildPlaywrightArgsForE2E(
  e2eTargets: string[],
  forwardedPlaywrightArgs: string[] = [],
  additionalArgs: string[] = []
): string[] {
  const hasForwardedPlaywrightTargets = findExplicitPlaywrightTargetIndexes(forwardedPlaywrightArgs).length > 0;
  return ['test', ...(e2eTargets.length > 0 || hasForwardedPlaywrightTargets ? [] : ['test/e2e/']), ...additionalArgs];
}

// Match the test/e2e path segment, not the '/e2e' substring: a unit target such as
// test/unit/e2eConfig.test.ts must not be classified as an e2e target.
const E2E_TARGET_REGEXP = /(?:^|\/)test\/e2e(?:\/|$)/;

function isE2eTarget(target: string): boolean {
  return E2E_TARGET_REGEXP.test(target);
}

export function resolveTestExecutionTargets(
  testTargets: string[],
  forwardedPlaywrightArgs: string[] = []
): { shouldRunUnit: boolean; shouldRunE2e: boolean } {
  const hasE2eTargets = testTargets.some((target) => isE2eTarget(target));
  // Non-e2e targets (test/unit/ and test/debug/) run through the unit-test runner.
  const hasUnitTargets = testTargets.some((target) => !isE2eTarget(target));
  const shouldRunAllTests = testTargets.length === 0 && forwardedPlaywrightArgs.length === 0;

  return {
    shouldRunUnit: shouldRunAllTests || hasUnitTargets,
    shouldRunE2e: shouldRunAllTests || hasE2eTargets || forwardedPlaywrightArgs.length > 0,
  };
}
