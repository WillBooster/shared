import type { Args, Options } from '@willbooster/args';

import { shellEscapeArgument } from '../utils/shell.js';

export const scriptOptions = {
  watch: {
    description: 'Whether to watch files',
    type: 'boolean',
  },
  dockerOptions: {
    description:
      'Arguments for "docker run"; each value is one argv token, not shell-split (repeat to append, greedy until next option or --; use = for values starting with -, e.g. --docker-options=-p --docker-options=8080:80)',
    type: 'string',
    multiple: 'greedy',
    // It can hold `--env NAME=value`.
    secret: true,
    default: [],
  },
} as const satisfies Options;

export type ScriptArgv = Partial<Args<typeof scriptOptions>> & {
  args?: string[];
  normalizedArgsText?: string;
  normalizedDockerOptionsText?: string;
  /** Whether the start prepares the data of a Worker's local D1, running the package's seed after migrating it. */
  seedsLocalD1?: boolean;
  silent?: boolean;
  verbose?: boolean;
};

export function normalizeArgs(argv: ScriptArgv): void {
  argv.normalizedArgsText = (argv.args ?? []).map(shellEscapeArgument).join(' ');
  argv.normalizedDockerOptionsText = (argv.dockerOptions ?? []).map(shellEscapeArgument).join(' ');
}

export function toDevNull(argv: unknown): string {
  return (argv as { silent: boolean }).silent ? ` > /dev/null` : '';
}
