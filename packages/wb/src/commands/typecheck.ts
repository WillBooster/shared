import fs from 'node:fs';
import path from 'node:path';

import { parseDocument } from '@willbooster/jsonc';
import type { ArgumentsCamelCase, CommandModule, InferredOptionTypes } from 'yargs';

import { findDescendantProjects } from '../project.js';
import type { Project } from '../project.js';
import { runWithSpawnInParallel } from '../scripts/run.js';
import type { sharedOptionsBuilder } from '../sharedOptionsBuilder.js';
import { isCI } from '../utils/ci.js';
import { colorize } from '../utils/colorize.js';
import { buildLintCommand, buildWorkspaceIgnorePatterns } from './lint.js';

const builder = {} as const;

const bunCheckCommand = 'bun check --no-script';

type TypeCheckCommandOptions = InferredOptionTypes<typeof builder & typeof sharedOptionsBuilder>;
export type TypeCheckCommandArgv = ArgumentsCamelCase<TypeCheckCommandOptions>;

export const typeCheckCommand: CommandModule<unknown, TypeCheckCommandOptions> = {
  command: 'typecheck',
  describe: 'Run type checking. Environment variables are not loaded.',
  builder,
  async handler(argv) {
    process.exit(await typeCheck(argv));
  },
};

export async function typeCheck(argv: TypeCheckCommandArgv): Promise<number> {
  const projects = await findDescendantProjects(argv, false);
  if (!projects) {
    console.error(colorize('red', 'No project found.'));
    return 1;
  }

  let removedNextDir = false as boolean;
  const promises = projects.descendants.map(async (project) => {
    const commands = buildTypeCheckCommands(project, projects.descendants);
    while (commands.length > 0) {
      const exitCode = await runWithSpawnInParallel(commands.join(' && '), project, argv, {
        ci: projects.descendants.length > 1,
        exitIfFailed: false,
        preserveColor: true,
      });

      const nextDirPath = path.join(project.dirPath, '.next');
      // Only the compiler reads Next.js's generated types; deleting the cache cannot fix a lint error.
      if (exitCode && commands.some((command) => command.startsWith(bunCheckCommand)) && fs.existsSync(nextDirPath)) {
        fs.rmSync(nextDirPath, { force: true, recursive: true });
        console.info(colorize('yellow', 'Removed `.next` directory. We will re-try type checking.'));
        removedNextDir = true;
        continue;
      }

      return exitCode;
    }
  });
  const exitCodes = await Promise.all(promises);
  let finalExitCode = 0;
  for (const exitCode of exitCodes) {
    if (exitCode) finalExitCode = exitCode;
  }
  if (!finalExitCode)
    console.info(
      colorize(
        'green',
        removedNextDir
          ? '-----\nNo type errors found. Please ignore the previous type errors, as they were caused by outdated Next.js cache files.'
          : 'No type errors found.'
      )
    );
  return finalExitCode;
}

/**
 * Every type-check command this project runs, as scripts for `normalizeScript`. Exported so
 * `wb verify`'s step recap can name the same tools instead of re-deriving the conditions, which
 * would silently go stale the next time this list changes.
 */
export function buildTypeCheckCommands(project: Project, projects: Project[]): string[] {
  const commands = buildTypeScriptTypeCheckCommands(project, projects);
  if (!project.packageJson.workspaces && project.hasOwnDependency('pyright')) {
    commands.push('YARN pyright');
  }
  return commands;
}

function buildTypeScriptTypeCheckCommands(project: Project, projects: Project[]): string[] {
  if (project.packageJson.workspaces && !project.hasSourceCode) {
    // The root tsconfig includes workspace sources that need their own compiler options.
    // Bun lint limits diagnostics to the files left after excluding those workspaces.
    const command = buildLintCommand(
      project,
      { fix: false, format: false, quiet: true, allowAllRules: true },
      undefined,
      buildWorkspaceIgnorePatterns(project, projects, compilesItself)
    );
    return command ? [command] : [];
  }
  if (!compilesItself(project)) return [];
  const ci = isCI(project.env.CI);

  // Bun applies a CLI cache path to every referenced project, causing their writes to collide.
  const configPath = path.join(project.dirPath, 'tsconfig.json');
  if (!canUseProjectCache(configPath)) return [ci ? `${bunCheckCommand} --force` : bunCheckCommand];

  // A cache in outDir would make buildIfNeeded mistake it for an existing build.
  return [
    `${bunCheckCommand} ${ci ? '--force' : '--incremental'} --tsBuildInfoFile node_modules/.cache/wb.tsbuildinfo`,
  ];
}

function canUseProjectCache(configPath: string): boolean {
  if (!fs.existsSync(configPath)) return false;
  const content = fs.readFileSync(configPath, 'utf8');
  try {
    const config = parseDocument(content);
    return config.hasIn([]) && !config.has('references');
  } catch {
    // Let the compiler report malformed configs.
    return false;
  }
}

function compilesItself(project: Project): boolean {
  // `bun check` needs no `typescript` dependency, so wbfy marks the packages that contain
  // TypeScript with a `typecheck` script; a package not yet wbfy-managed may declare `typescript` instead.
  return !!project.packageJson.scripts?.typecheck || project.hasOwnDependency('typescript');
}

export const tcCommand: CommandModule<unknown, TypeCheckCommandOptions> = {
  ...typeCheckCommand,
  command: 'tc',
};
