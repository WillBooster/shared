import path from 'node:path';

import { getGlobIgnore } from '@willbooster/shared-lib-node/src';
import fg from 'fast-glob';
import type { ArgumentsCamelCase, Argv, CommandModule, InferredOptionTypes } from 'yargs';

import { findSelfProject, type Project } from '../project.js';
import type { sharedOptionsBuilder } from '../sharedOptionsBuilder.js';
import { colorize } from '../utils/colorize.js';
import { runPackageCommand } from '../utils/packageCommand.js';
import { shellEscapeArgument } from '../utils/shell.js';

const argumentsBuilder = {
  files: { type: 'string', array: true, default: [] as string[], describe: 'Slidev deck files to check' },
} as const;

const builder = {
  fix: { type: 'boolean', default: false, describe: 'Apply fixes suggested by slidev-check' },
} as const;

type SlidevCheckOptions = InferredOptionTypes<typeof argumentsBuilder & typeof builder & typeof sharedOptionsBuilder>;
type SlidevCheckArgv = ArgumentsCamelCase<SlidevCheckOptions>;

export const slidevCheckCommand: CommandModule<unknown, SlidevCheckOptions> = {
  command: 'slidev-check [files..]',
  describe: 'Check selected Slidev decks, or all *.slidev.md decks when no files are given',
  builder: (yargs: Argv<unknown>) =>
    yargs.options(builder).positional('files', argumentsBuilder.files) as Argv<SlidevCheckOptions>,
  async handler(argv) {
    const project = findSelfProject(argv, false);
    if (!project) {
      console.error(colorize('red', 'No project found.'));
      process.exitCode = 1;
      return;
    }
    const files = [...argv.files, ...argv._.slice(1)];
    const deckPaths =
      files.length > 0 ? files.map((file) => path.resolve(String(file))) : await findSlidevDecks(project);
    if (deckPaths.length === 0) {
      console.info('No Slidev decks found.');
      return;
    }
    process.exitCode = await checkSlidevDecks(project, deckPaths, argv);
  },
};

export async function findSlidevDecks(project: Project): Promise<string[]> {
  // Keep discovery identical to wbfy's dependency detection, including ignored fixture and build directories.
  const deckPaths = await fg.glob('**/*.slidev.md', {
    dot: true,
    cwd: project.dirPath,
    ignore: await getGlobIgnore(project.dirPath),
  });
  return deckPaths.toSorted((a, b) => a.localeCompare(b));
}

export async function checkSlidevDecks(
  project: Project,
  deckPaths: string[],
  argv: Pick<SlidevCheckArgv, 'dryRun' | 'verbose'> & { fix?: boolean }
): Promise<number> {
  for (const deckPath of deckPaths) {
    if (argv.dryRun) {
      console.info(`Textlint: ${deckPath} (dry run)`);
    } else {
      // Module caching keeps this lazy for dry runs and empty deck lists without reloading it for each deck.
      const { lintSlidevText } = await import('../utils/slidevTextlint.js');
      const textlintExitCode = await lintSlidevText(path.resolve(project.dirPath, deckPath), project.rootDirPath);
      if (textlintExitCode !== 0) return textlintExitCode;
    }
    const quotedDeckPath = shellEscapeArgument(deckPath);
    const command = `${project.packageManagerCommand} slidev-check ${argv.fix ? '--fix ' : ''}${quotedDeckPath}`;
    const exitCode = await runPackageCommand(command, project, argv, { allowFailure: true });
    if (exitCode !== 0) return exitCode;
  }
  return 0;
}
