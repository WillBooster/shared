import path from 'node:path';

import type { EnvReaderOptions } from '@willbooster/shared-lib-node/src';

import type { TestArgv } from '../../commands/test.js';
import type { Project } from '../../project.js';
import { isProjectEnvironment } from '../../project.js';
import { buildEnvReaderOptionArgs } from '../../sharedOptions.js';
import { readBunTestTimeout } from '../../utils/bunfig.js';
import { getChosenLocalStateDir, getLocalStateDir } from '../../utils/cloudflare.js';
import {
  findCloudflareConfigPath,
  formatD1DatabaseNames,
  resolveCloudflareMode,
  resolveLocalCloudflareConfig,
} from '../../utils/cloudflareConfig.js';
import { ensurePort } from '../../utils/port.js';
import { buildShellCommand, buildShellEnvironmentAssignment } from '../../utils/shell.js';
import { dockerScripts } from '../dockerScripts.js';
import { drizzleScripts, findDrizzleConfig, usesDrizzleKitForD1 } from '../drizzleScripts.js';
import { buildLocalD1MigrationCommands, selectLocalD1Migrations } from '../localD1Scripts.js';
import { prismaScripts } from '../prismaScripts.js';
import type { ScriptArgv } from '../scriptOptions.js';
import { toDevNull } from '../scriptOptions.js';

export interface TestE2EOptions {
  /** '--e2e generate' calls 'codegen http://localhost:8080' */
  playwrightArgs?: string[];
  /** Raw Playwright args forwarded after `wb test -- ...` */
  forwardedPlaywrightArgs?: string[];
}

const directServerStabilizationSeconds = 2;

/**
 * A collection of scripts for executing an app.
 * Note that YARN zzz` is replaced with `yarn zzz` or `node_modules/.bin/zzz`.
 */
export abstract class BaseScripts {
  private readonly shouldWaitAndOpenApp: boolean;
  protected constructor(shouldWaitAndOpenApp: boolean) {
    this.shouldWaitAndOpenApp = shouldWaitAndOpenApp;
  }

  buildDocker(project: Project, version: string): string {
    return dockerScripts.buildImage(project, version);
  }

  async startDev(project: Project, argv: ScriptArgv): Promise<string> {
    await ensurePort(project);
    return this.withWaitAndOpenApp(project, argv, this.startDevProtected(project, argv));
  }
  async startProduction(project: Project, argv: ScriptArgv): Promise<string> {
    await ensurePort(project);
    return this.withWaitAndOpenApp(project, argv, this.startProductionProtected(project, argv));
  }
  async startTest(project: Project, argv: ScriptArgv): Promise<string> {
    await ensurePort(project);
    return this.startProductionProtected(project, argv);
  }
  async startDocker(project: Project, argv: ScriptArgv): Promise<string> {
    await ensurePort(project);
    const startCommand = dockerScripts.stopAndStart(
      project,
      argv.normalizedDockerOptionsText ?? '',
      argv.normalizedArgsText ?? ''
    );
    return `${this.buildDocker(project, 'development')}
      && ${this.withWaitAndOpenApp(project, argv, startCommand)}`;
  }

  private withWaitAndOpenApp(project: Project, argv: ScriptArgv, startCommand: string): string {
    if (!this.shouldWaitAndOpenApp || !process.stdout.isTTY) return startCommand;

    return buildConcurrentlyCommand(argv, ['--kill-others-on-fail'], [startCommand, this.waitAndOpenApp(project)]);
  }

  protected abstract startDevProtected(_: Project, argv: ScriptArgv): string;
  protected startProductionProtected(project: Project, argv: ScriptArgv): string {
    const customStartScriptPath = findCustomProductionStartScriptPath(project);
    if (customStartScriptPath) {
      const startCommand =
        `${buildShellCommand(['bash', customStartScriptPath])} ${argv.normalizedArgsText ?? ''}`.trim();
      // A start script found at the monorepo root (cf. Project.findFile) is written to run from
      // the root, like Docker's WORKDIR, so its cwd must be the directory containing scripts/.
      const scriptRootDirPath = path.dirname(path.dirname(customStartScriptPath));
      return this.buildProductionCommand(project, argv, [
        ...buildCustomWorkerStartD1MigrationCommands(project),
        project.buildCommand,
        scriptRootDirPath === project.dirPath
          ? startCommand
          : `(${buildShellCommand(['cd', scriptRootDirPath])} && ${startCommand})`,
      ]);
    }

    const ecosystemConfigPath = findEcosystemConfigPath(project);
    const commands = ecosystemConfigPath
      ? [
          ...buildCustomWorkerStartD1MigrationCommands(project),
          project.buildCommand,
          `pm2-runtime start --no-autorestart ${ecosystemConfigPath}`,
        ]
      : this.buildDefaultProductionStartCommands(project, argv);

    return this.buildProductionCommand(project, argv, commands);
  }

  protected buildDefaultProductionStartCommands(project: Project, argv: ScriptArgv): string[] {
    return [
      project.buildCommand,
      `${project.isBunAvailable ? 'bun' : 'node'} dist/index.js ${argv.normalizedArgsText ?? ''}`.trim(),
    ];
  }

  protected buildProductionCommand(project: Project, argv: ScriptArgv, commands: string[]): string {
    const migrationCommands = this.buildMigrationCommands(project);
    // Splitting may cut through a `(cd … && …)` subshell, but rejoining with ' && ' and per-piece
    // redirects keeps the script valid, and wb-generated paths never contain '&&'.
    return [...migrationCommands.flatMap((cmd) => cmd.split('&&')), ...commands]
      .filter(Boolean)
      .map((cmd) => `${cmd} ${toDevNull(argv)}`.trim())
      .join(' && ');
  }

  protected buildMigrationCommands(project: Project): string[] {
    const mode = resolveCloudflareMode(project);
    // Test-environment Worker state is disposable; wipe it entirely (not just D1) before
    // migrating, since stale KV cache entries or Durable Object storage can break e2e tests.
    // A state directory the caller chose belongs to the caller, who may run several instances.
    const localStateWipeCommands =
      mode === 'test' && findCloudflareConfigPath(project) && !getChosenLocalStateDir(project)
        ? [`rm -Rf "${getLocalStateDir(project, mode)}"`]
        : [];
    const d1Databases = resolveLocalCloudflareConfig(project, mode)?.d1Databases ?? [];
    const { unmanagedD1Databases } = selectLocalD1Migrations(project, mode);
    if (unmanagedD1Databases.length > 0) {
      console.warn(
        `No D1 migration mechanism detected for ${formatD1DatabaseNames(unmanagedD1Databases)}; wb will not run local D1 migrations for them.`
      );
    }
    // The Worker's start commands migrate its D1 bindings with whichever mechanism they use. A
    // drizzle config targeting another database still needs to migrate that database, without
    // receiving the local D1 URL.
    const drizzleMigrationCommand = !project.hasDrizzle
      ? undefined
      : d1Databases.length === 0
        ? drizzleScripts.migrateForStart(project)
        : !usesDrizzleKitForD1(project) && findDrizzleConfig(project)
          ? drizzleScripts.migrate(project)
          : undefined;
    return [
      ...localStateWipeCommands,
      ...(project.hasPrisma ? [prismaScripts.migrate(project)] : []),
      ...(drizzleMigrationCommand ? [drizzleMigrationCommand] : []),
    ];
  }

  // The port must be resolved before building the start command: some builders (vinext, Workers,
  // Docker) embed it in the command text instead of reading the PORT environment variable.
  async testE2EDev(project: Project, argv: TestArgv, options: TestE2EOptions): Promise<string> {
    await ensurePort(project);
    return this.testE2EProtected(project, argv, this.startDevProtected(project, argv), options);
  }
  async testE2EProduction(project: Project, argv: TestArgv, options: TestE2EOptions): Promise<string> {
    await ensurePort(project);
    return this.testE2EProtected(project, argv, this.startProductionProtected(project, argv), options);
  }
  async testE2EDocker(project: Project, argv: TestArgv, options: TestE2EOptions): Promise<string> {
    await ensurePort(project);
    return this.testE2EProtected(project, argv, dockerScripts.stopAndStart(project), options, true);
  }
  /**
   * Passes once the dev server answers HTTP requests as the e2e phase requires; the server exiting
   * before that fails, whatever its exit code. A TCP check alone would pass while a local Worker
   * server is still starting, and stopping it then hides a crash of its start.
   */
  async testStart(project: Project, argv: ScriptArgv): Promise<string> {
    const port = await ensurePort(project);
    // In the test environment the dev server runs against fresh, disposable state (e.g. an empty
    // local D1), so the schema must be migrated first: an app whose pages query the database
    // would otherwise answer 500 to the startup check.
    const preparesData = isProjectEnvironment(project, 'test');
    const migrationCommands = preparesData ? this.buildMigrationCommands(project) : [];
    // Use empty NODE_ENV to avoid "production" mode in some frameworks.
    const startupCheckCommand = `${buildShellEnvironmentAssignment('NODE_ENV', '')} ${buildServerCheckCommand(
      argv,
      this.startDevProtected(project, { ...argv, seedsLocalD1: preparesData }),
      buildE2EReadinessCommand(port, false, project.playwrightWebServerUrlPath)
    )}`;
    return [...migrationCommands, startupCheckCommand].join(' && ');
  }

  async testE2EProtected(
    project: Project,
    argv: TestArgv,
    startCommand: string,
    options: TestE2EOptions,
    isDocker = false
  ): Promise<string> {
    const port = await ensurePort(project);
    const playwrightCommand = this.buildPlaywrightOnlyCommand(project, argv, options);
    if (project.skipLaunchingServerForPlaywright) {
      return playwrightCommand;
    }

    return buildE2ECommand(argv, startCommand, port, isDocker, playwrightCommand, project.playwrightWebServerUrlPath);
  }

  /**
   * Just runs Playwright (plus the optional `test/e2e-additional` script), without launching the app.
   * Use when Playwright's own `webServer` config builds and starts the app under test.
   */
  protected buildPlaywrightOnlyCommand(
    project: Project,
    argv: TestArgv,
    { forwardedPlaywrightArgs = [], playwrightArgs = ['test', 'test/e2e/'] }: TestE2EOptions
  ): string {
    const suffix = this.additionalE2ECommand(project, argv, forwardedPlaywrightArgs);
    if (argv.allowNoTests) forwardedPlaywrightArgs = ['--pass-with-no-tests', ...forwardedPlaywrightArgs];
    if (argv.grep !== undefined) forwardedPlaywrightArgs = [`--grep=${argv.grep}`, ...forwardedPlaywrightArgs];
    return `${buildPlaywrightCommand(playwrightArgs, argv.targets, argv.bail, forwardedPlaywrightArgs)}${suffix}`;
  }

  protected additionalE2ECommand(project: Project, argv: TestArgv, forwardedArgs: string[] = []): string {
    const hasSelection =
      argv.targets?.length ||
      argv.grep !== undefined ||
      findExplicitPlaywrightTargetIndexes(forwardedArgs).length > 0 ||
      forwardedArgs.some((arg) =>
        /^(?:-[gG]|--(?:grep|grep-invert|project|shard|test-list|test-list-invert|only-changed|last-failed)(?:=|$))/.test(
          arg
        )
      );
    return !hasSelection && project.packageJson.scripts?.['test/e2e-additional'] ? ' && YARN test/e2e-additional' : '';
  }

  /**
   * Whether `wb test` should apply the unit runner's output handling to the e2e phase (the default
   * path's log dedupe would drop repeated failure details). True only when the e2e command is the
   * bare unit runner: http-server and Workers projects may also emit it, but wrapped in
   * `wb concurrently` with a live server whose repetitive logs are what the dedupe exists for.
   */
  usesUnitRunnerForE2e(_: Project): boolean {
    return false;
  }

  validateTestSelection(_project: Project, _argv: TestArgv, _forwardedArgs: string[]): void {}

  testUnit(project: Project, argv: TestArgv): string {
    return this.buildUnitRunnerCommand(project, argv, ['--parallel']);
  }

  /**
   * `bunOptions` apply only to `bun test`. The e2e callers pass none: their files share one live
   * server or real external services, so they must not run in parallel worker processes.
   */
  protected buildUnitRunnerCommand(project: Project, argv: TestArgv, bunOptions: string[] = []): string {
    const targets = argv.targets?.map(String);
    const nameFilter = argv.grep === undefined ? [] : [`-t=${argv.grep}`];
    if (project.hasVitest) {
      // Since this command is referred from other commands, we have to use "vitest run" (non-interactive mode).
      return buildShellCommand([
        'YARN',
        'vitest',
        'run',
        ...(targets?.length ? targets : ['test/unit/']),
        ...nameFilter,
        '--passWithNoTests',
        '--allowOnly',
        '--watch=false',
        ...(argv.bail ? ['--bail=1'] : []),
      ]);
    } else if (project.isBunAvailable) {
      const timeout = readBunTestTimeout(project.dirPath);
      return buildShellCommand([
        'bun',
        'test',
        ...(targets?.length ? targets : ['test/unit/']),
        ...(argv.bail ? ['--bail'] : []),
        ...nameFilter,
        ...(argv.allowNoTests ? ['--pass-with-no-tests'] : []),
        ...(timeout === undefined ? [] : [`--timeout=${timeout}`]),
        ...bunOptions,
      ]);
    }
    return 'echo "No tests."';
  }

  protected waitApp(project: Project): string {
    const port = project.env.PORT;
    return `${buildWaitOnLoopbackCommand(port, '-t 10000')} 2> /dev/null
      || ${buildWaitOnLoopbackCommand(port, '-t 10000 -i 500')} 2> /dev/null
      || ${buildWaitOnLoopbackCommand(port, '-t 10000 -i 1000')} 2> /dev/null
      || ${buildWaitOnLoopbackCommand(port, '-t 10000 -i 2000')} 2> /dev/null
      || ${buildWaitOnLoopbackCommand(port, '-t 20000 -i 4000')} 2> /dev/null
      || ${buildWaitOnLoopbackCommand(port, '-t 60000 -i 5000')} 2> /dev/null
      || ${buildWaitOnLoopbackCommand(port, '-t 90000 -i 10000')}`;
  }

  protected waitAndOpenApp(project: Project): string {
    const port = project.env.PORT;
    return `${this.waitApp(
      project
    )} || ${buildWaitOnLoopbackCommand(port)} && YARN wb open-cli --optional http://\${HOST:-localhost}:${port}`;
  }
}

/** Runs the tests once the server is ready and ends with their result; the server exiting first is a failure. */
export function buildE2ECommand(
  argv: EnvReaderOptions,
  startCommand: string,
  port: string | number,
  isDocker: boolean,
  testCommand: string,
  readinessPath = ''
): string {
  return buildServerCheckCommand(
    argv,
    startCommand,
    `${buildE2EReadinessCommand(port, isDocker, readinessPath)} && ${testCommand}`
  );
}

/**
 * Runs the check beside the server and ends with the check's result, stopping the server; the
 * server exiting first is a failure even with code 0.
 */
function buildServerCheckCommand(argv: EnvReaderOptions, startCommand: string, checkCommand: string): string {
  return buildConcurrentlyCommand(
    argv,
    ['--kill-others', '--success', 'first'],
    [`${startCommand} && exit 1`, checkCommand]
  );
}

function buildConcurrentlyCommand(argv: EnvReaderOptions, flags: string[], commands: string[]): string {
  return buildShellCommand(['YARN', 'wb', 'concurrently', ...buildEnvReaderOptionArgs(argv), ...flags, ...commands]);
}

export function buildE2EReadinessCommand(port: string | number, isDocker: boolean, readinessPath = ''): string {
  const listeningCommand = buildWaitOnLoopbackCommand(port, '-t 600000 -i 2000');
  const respondingCommand = buildHttpReadinessCommand(port, readinessPath);
  // docker-proxy accepts TCP before the app is ready, so every path requires an HTTP response.
  // Direct servers then require another response after the normal two-second polling interval.
  // A local Worker server exposes no stronger readiness signal than a completed response, and starting a full
  // client burst immediately after its first response can race workerd startup and crash it with
  // broken pipes. curl intentionally accepts redirects and authentication errors.
  return isDocker
    ? `${listeningCommand} && ${respondingCommand}`
    : `${listeningCommand} && ${respondingCommand} && sleep ${directServerStabilizationSeconds} && ${respondingCommand}`;
}

/**
 * Builds a wait-on boot check for a listening loopback port. A TCP check treats redirects and
 * authentication responses as a successfully started server; an HTTP status check would keep
 * waiting even though Playwright can already use the app. `localhost` lets Node try both address
 * families when a dev server binds only IPv4 or IPv6.
 */
export function buildWaitOnLoopbackCommand(port: string | number | undefined, waitOnArgs?: string): string {
  if (port === undefined || port === '') throw new Error('Port is required for the loopback readiness check.');
  return `YARN wb wait-on ${waitOnArgs ? `${waitOnArgs} ` : ''}tcp:localhost:${port}`;
}

/**
 * Builds an HTTP readiness check that requires an actual response from the app. A TCP check alone
 * is not enough for Dockerized servers: docker-proxy accepts connections as soon as the port is
 * published, long before the app inside the container listens, so tests would start against a dead
 * backend and the run dies in a kill-others cascade. Redirects and client errors count as ready
 * (curl without -f), so redirecting or auth-guarded servers still pass — the reason the boot check
 * moved from http-get to tcp in the first place; curl's `--retry` still retries the statuses it
 * treats as transient (408, 429, 500, 502, 503, 504). The request goes to the path of the Playwright config's
 * `webServer.url` when it names one: the root page of an app may be costly, or may cache what it
 * computed from the database before the tests prepared their data.
 */
function buildHttpReadinessCommand(port: string | number, readinessPath: string): string {
  return `curl -s -o /dev/null -m 5 --retry 150 --retry-delay 2 --retry-all-errors http://localhost:${port}${readinessPath}`;
}

/**
 * A custom start of a Worker bypasses the Worker's start commands, which migrate its local D1, so
 * the migration runs before it.
 */
function buildCustomWorkerStartD1MigrationCommands(project: Project): string[] {
  return findCloudflareConfigPath(project)
    ? buildLocalD1MigrationCommands(project, resolveCloudflareMode(project), true)
    : [];
}

function findCustomProductionStartScriptPath(project: Project): string | undefined {
  try {
    return project.findFile('scripts/start-production.sh');
  } catch {
    return;
  }
}

function findEcosystemConfigPath(project: Project): string | undefined {
  try {
    return project.findFile('ecosystem.config.cjs');
  } catch {
    return;
  }
}

function buildPlaywrightCommand(
  playwrightArgs: string[],
  targets: TestArgv['targets'],
  bail?: boolean,
  forwardedPlaywrightArgs: string[] = []
): string {
  const base = ['BUN', 'playwright'];
  const normalizedTargets = targets?.map(String);
  if (playwrightArgs[0] !== 'test' || !normalizedTargets?.length) {
    return appendPlaywrightBailOption([...base, ...playwrightArgs, ...forwardedPlaywrightArgs], bail);
  }

  const rest = playwrightArgs.slice(1);
  const explicitTargetIndexes = findExplicitPlaywrightTargetIndexes(rest);
  const restWithoutExplicitTarget =
    explicitTargetIndexes.length === 0 ? rest : rest.filter((_, index) => !explicitTargetIndexes.includes(index));
  return appendPlaywrightBailOption(
    [...base, 'test', ...normalizedTargets, ...restWithoutExplicitTarget, ...forwardedPlaywrightArgs],
    bail
  );
}

function appendPlaywrightBailOption(commandArgs: string[], bail?: boolean): string {
  const playwrightIndex = commandArgs.indexOf('playwright');
  const isPlaywrightTestCommand = playwrightIndex !== -1 && commandArgs[playwrightIndex + 1] === 'test';
  if (!bail || !isPlaywrightTestCommand) {
    return buildShellCommand(commandArgs);
  }
  if (commandArgs.some((arg) => arg === '--max-failures' || arg.startsWith('--max-failures='))) {
    return buildShellCommand(commandArgs);
  }
  return buildShellCommand([...commandArgs, '--max-failures=1']);
}

type PlaywrightOptionValueMode = 'optional' | 'required' | 'variadic';

export function findExplicitPlaywrightTargetIndexes(args: string[]): number[] {
  let pendingValueMode: PlaywrightOptionValueMode | undefined;
  const targetIndexes: number[] = [];

  for (const [index, arg] of args.entries()) {
    if (pendingValueMode) {
      if (pendingValueMode === 'required' || !arg.startsWith('-')) {
        if (pendingValueMode !== 'variadic') pendingValueMode = undefined;
        continue;
      }
      pendingValueMode = undefined;
    }

    if (arg === '--') {
      return [...targetIndexes, ...args.slice(index + 1).map((_, offset) => index + 1 + offset)];
    }
    if (arg.startsWith('-') && arg !== '-') {
      pendingValueMode = getPlaywrightOptionValueMode(arg);
      continue;
    }
    targetIndexes.push(index);
  }

  return targetIndexes;
}

function getPlaywrightOptionValueMode(option: string): PlaywrightOptionValueMode | undefined {
  if (option === '--project') return 'variadic';
  if (option === '-u' || PLAYWRIGHT_TEST_OPTIONS_WITH_OPTIONAL_VALUES.has(option)) return 'optional';
  const optionsWithRequiredValues = option.startsWith('--')
    ? PLAYWRIGHT_TEST_OPTIONS_WITH_REQUIRED_VALUES
    : PLAYWRIGHT_TEST_SHORT_OPTIONS_WITH_REQUIRED_VALUES;
  return optionsWithRequiredValues.has(option) ? 'required' : undefined;
}

const PLAYWRIGHT_TEST_OPTIONS_WITH_REQUIRED_VALUES = new Set([
  '--add-reporter',
  '--browser',
  '--config',
  '--grep',
  '--grep-invert',
  '--global-timeout',
  '--last-failed-file',
  '--max-failures',
  '--output',
  '--repeat-each',
  '--reporter',
  '--retries',
  '--run-agents',
  '--shard',
  '--test-list',
  '--test-list-invert',
  '--timeout',
  '--trace',
  '--tsconfig',
  '--ui-host',
  '--ui-port',
  '--update-source-method',
  '--workers',
]);

const PLAYWRIGHT_TEST_OPTIONS_WITH_OPTIONAL_VALUES = new Set([
  '--debug',
  '--only-changed',
  '--shuffle',
  '--update-snapshots',
]);

const PLAYWRIGHT_TEST_SHORT_OPTIONS_WITH_REQUIRED_VALUES = new Set(['-c', '-g', '-G', '-j']);
