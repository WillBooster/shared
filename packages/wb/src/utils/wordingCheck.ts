import path from 'node:path';

import { spawnAsync } from '@willbooster/shared-lib-node/src';

import type { Project } from '../project.js';
import { listMarkdownFiles } from './japaneseSpacing.js';
import { buildShellCommand } from './shell.js';

const BASE_REF = 'origin/HEAD';
const VIOLATION_EXIT_CODE = 3;

/** The Markdown files that the branch changed since the merge-base with `origin/HEAD`, relative to the project. */
export async function findChangedMarkdownFiles(project: Project, rootDirPath: string): Promise<string[]> {
  const [checkedPaths, ...outputs] = await Promise.all([
    listMarkdownFiles(rootDirPath),
    runGit(project, ['diff', '--name-only', '--relative', '--diff-filter=d', '-z', '--merge-base', BASE_REF]),
    runGit(project, ['ls-files', '--others', '--exclude-standard', '-z']),
  ]);
  const changedFiles = new Set(outputs.flatMap((output) => output.split('\0')));
  return checkedPaths
    .map((filePath) => path.relative(project.dirPath, filePath))
    .filter((file) => changedFiles.has(file))
    .toSorted((a, b) => a.localeCompare(b));
}

/** Returns whether the files hold no unnatural expression, or undefined where the private package cannot run. */
export async function checkWording(project: Project, files: string[]): Promise<boolean | undefined> {
  const [command, ...args] = buildWordingCheckCommand(files);
  try {
    console.info(buildShellCommand([command, ...args]));
    const { status } = await spawnAsync(command, args, {
      collectOutput: false,
      cwd: project.dirPath,
      env: project.env,
      killOnExit: true,
      printingStderr: true,
      printingStdout: true,
    });
    if (status === 0) return true;
    // bunx exits with 1 when it cannot install the package, as for everyone without access to it.
    return status === VIOLATION_EXIT_CODE ? false : undefined;
  } catch {
    return undefined;
  }
}

export function buildWordingCheckCommand(files: string[]): [command: string, ...args: string[]] {
  return ['bunx', '@willbooster-private/agentic-workflows', 'check-wording', '--', ...files];
}

async function runGit(project: Project, args: string[]): Promise<string> {
  const { status, stdout } = await spawnAsync('git', args, { cwd: project.dirPath, env: project.env });
  return status === 0 ? stdout : '';
}
