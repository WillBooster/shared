import semver from 'semver';

import type { Project } from '../../project.js';
import type { ScriptArgv } from '../scriptOptions.js';
import { BaseScripts } from './baseScripts.js';

/**
 * A collection of scripts for executing Next.js commands.
 * Note that `YARN zzz` is replaced with `yarn zzz` or `node_modules/.bin/zzz`.
 */
class NextScripts extends BaseScripts {
  constructor() {
    super(true);
  }

  protected override startDevProtected(project: Project, argv: ScriptArgv): string {
    return `YARN next dev${needsWebpackFlag(project, argv) ? ' --webpack' : ''} ${argv.normalizedArgsText ?? ''}`.trim();
  }

  protected override buildDefaultProductionStartCommands(project: Project, argv: ScriptArgv): string[] {
    return [project.buildCommand, `YARN next start ${argv.normalizedArgsText ?? ''}`.trim()];
  }
}

const bundlerOptions = new Set(['--custom-webpack', '--turbo', '--turbopack', '--webpack']);

/**
 * Blitz's withBlitz RPC loader requires webpack. Next.js 16 defaults to Turbopack, which ignores webpack loaders,
 * while Next.js 15 defaults to webpack and rejects `--webpack` as an unknown option. Next.js also rejects a second
 * bundler option, so a forwarded one wins.
 */
function needsWebpackFlag(project: Project, argv: ScriptArgv): boolean {
  const nextVersion = project.packageJson.dependencies?.next;
  return (
    project.hasOwnDependency('blitz') &&
    !!nextVersion &&
    !!semver.validRange(nextVersion) &&
    semver.gte(semver.minVersion(nextVersion) ?? '0.0.0', '16.0.0') &&
    !argv.args?.some((arg) => bundlerOptions.has(arg))
  );
}

export const nextScripts = new NextScripts();
