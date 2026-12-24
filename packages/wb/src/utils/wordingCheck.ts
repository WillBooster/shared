import { spawnAsync } from '@willbooster/shared-lib-node/src';

import type { Project } from '../project.js';
import { buildShellCommand } from './shell.js';

const BASE_REF = 'origin/HEAD';
const VIOLATION_EXIT_CODE = 3;

/** The Markdown files that the branch changed since the merge-base with `origin/HEAD`, relative to the project. */
export async function findChangedMarkdownFiles(project: Project): Promise<string[]> {
  const outputs = await Promise.all([
    runGit(project, ['diff', '--name-only', '--relative', '--diff-filter=d', '-z', '--merge-base', BASE_REF]),
    runGit(project, ['ls-files', '--others', '--exclude-standard', '-z']),
  ]);
  return outputs
    .flatMap((output) => output.split('\0'))
    .filter((file) => file.endsWith('.md'))
    .toSorted((a, b) => a.localeCompare(b));
}

export function buildWordingCheckCommand(files: string[]): [command: string, ...args: string[]] {
  return ['bunx', '@willbooster-private/agentic-workflows', 'check-wording', '--', ...files];
}

/** Returns whether the files hold no unnatural expression, or undefined where the private package cannot run. */
export async function checkWording(project: Project, files: string[]): Promise<boolean | undefined> {
  const [command, ...args] = buildWordingCheckCommand(files);
  try {
    const { status, stdout } = await spawnAsync(command, args, { cwd: project.dirPath, env: project.env });
    if (status === 0) return true;
    // bunx exits with 1 when it cannot install the package, as for everyone without access to it.
    if (status !== VIOLATION_EXIT_CODE) return undefined;
    console.info(`${buildShellCommand([command, ...args])}\n${stdout}`);
    return false;
  } catch {
    return undefined;
  }
}

async function runGit(project: Project, args: string[]): Promise<string> {
  const { status, stdout } = await spawnAsync('git', args, { cwd: project.dirPath, env: project.env });
  return status === 0 ? stdout : '';
}
