import type { TestArgv } from '../../commands/test.js';
import type { Project } from '../../project.js';
import { SERVER_LOG_FILE } from '../../utils/log.js';
import { buildShellCommand } from '../../utils/shell.js';
import { dockerScripts } from '../dockerScripts.js';
import type { ScriptArgv } from '../scriptOptions.js';
import type { TestE2EOptions } from './baseScripts.js';
import { BaseScripts } from './baseScripts.js';
import { adaptForwardedArgsForUnitRunner, validateUnitRunnerTestSelection } from './unitRunnerArgs.js';

/**
 * A collection of scripts for executing an app that utilizes an HTTP server like express.
 * Note that `YARN zzz` is replaced with `yarn zzz` or `node_modules/.bin/zzz`.
 */
class PlainAppScripts extends BaseScripts {
  constructor() {
    super(false);
  }

  protected startDevProtected(_1: Project, _2: ScriptArgv): string {
    throw new Error('This method should not be called.');
  }

  override startDev(_: Project, argv: ScriptArgv): Promise<string> {
    return Promise.resolve(
      `YARN build-ts run ${argv.watch ? '--watch' : ''} src/index.ts -- ${argv.normalizedArgsText ?? ''}`
    );
  }
  override startProduction(project: Project, argv: ScriptArgv): Promise<string> {
    return Promise.resolve(
      `${project.buildCommand} && ${project.isBunAvailable ? 'bun run' : 'node'} dist/index.js ${argv.normalizedArgsText ?? ''} | tee ${SERVER_LOG_FILE}`
    );
  }
  override startTest(): Promise<string> {
    return Promise.resolve(`echo 'do nothing.'`);
  }
  override startDocker(project: Project, argv: ScriptArgv): Promise<string> {
    return Promise.resolve(
      `${this.buildDocker(project, 'development')} && ${dockerScripts.stopAndStart(
        project,
        argv.normalizedDockerOptionsText ?? '',
        argv.normalizedArgsText ?? ''
      )}`
    );
  }

  override testE2EDev(project: Project, argv: TestArgv, options: TestE2EOptions): Promise<string> {
    return this.testE2EWithoutServer(project, argv, options);
  }
  override testE2EProduction(project: Project, argv: TestArgv, options: TestE2EOptions): Promise<string> {
    return this.testE2EWithoutServer(project, argv, options);
  }
  // A plain project has no server to containerize; `wb test-on-ci` must still run every non-debug
  // test, so the Docker path runs the same suite on the host as the non-Docker path.
  override testE2EDocker(project: Project, argv: TestArgv, options: TestE2EOptions): Promise<string> {
    return this.testE2EWithoutServer(project, argv, options);
  }
  override usesUnitRunnerForE2e(project: Project): boolean {
    return !project.hasPlaywrightConfig;
  }

  override validateTestSelection = validateUnitRunnerTestSelection;

  // A library has no server of its own, but it may ship a self-contained Playwright fixture whose
  // config builds and starts the app under test via a `webServer` block (e.g. a Next.js fixture that
  // verifies the published package imports cleanly). Run Playwright directly in that case — including
  // on CI, where Playwright's own `webServer` starts the fixture. Otherwise run `test/e2e/` with the
  // unit-test runner: CLI and library projects keep slow tests hitting real external dependencies
  // there, and without this path they would never run.
  private async testE2EWithoutServer(project: Project, argv: TestArgv, options: TestE2EOptions): Promise<string> {
    if (project.hasPlaywrightWebServerConfig) {
      return this.buildPlaywrightOnlyCommand(project, argv, options);
    }
    // A Playwright config without `webServer` expects an externally managed server (the shape wbfy's
    // playwrightConfig fixer documents); its specs cannot run under the unit runner.
    if (project.hasPlaywrightConfig) {
      return `echo 'do nothing.'`;
    }
    // `wb test -- <args>` enables the e2e phase, so dropping the forwarded args here would run the
    // whole (potentially paid) suite unfiltered; translate what the unit runners understand.
    const forwarded = adaptForwardedArgsForUnitRunner(options.forwardedPlaywrightArgs ?? []);
    if (forwarded.unsupportedOption !== undefined) {
      this.validateTestSelection(project, argv, options.forwardedPlaywrightArgs ?? []);
      return buildShellCommand([
        'echo',
        `Skipping test/e2e/ (cannot forward the Playwright arg to the unit-test runner: ${forwarded.unsupportedOption}).`,
      ]);
    }
    const explicitTargets = [...(argv.targets ?? []), ...forwarded.targets];
    const targets = explicitTargets.length > 0 ? explicitTargets : ['test/e2e/'];
    const unitRunnerCommand = this.buildUnitRunnerCommand(project, { ...argv, targets });
    return forwarded.flags.length > 0
      ? `${unitRunnerCommand} ${buildShellCommand(forwarded.flags)}`
      : unitRunnerCommand;
  }
  override testStart(): Promise<string> {
    return Promise.resolve(`echo 'do nothing.'`);
  }
}

export const plainAppScripts = new PlainAppScripts();
