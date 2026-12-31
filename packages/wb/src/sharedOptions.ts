import type { Args, Options } from '@willbooster/args';
import { envOptions } from '@willbooster/shared-lib-node/src';
import type { EnvReaderOptions } from '@willbooster/shared-lib-node/src';

export const sharedOptions = {
  ...envOptions,
  workingDir: {
    description: 'A working directory',
    type: 'string',
    alias: 'w',
  },
  dryRun: {
    description: 'Whether to skip actual command execution',
    type: 'boolean',
    alias: ['dry', 'd'],
  },
} as const satisfies Options;

export const sharedOptionsWithoutEnv = {
  ...sharedOptions,
  cascadeEnv: { ...envOptions.cascadeEnv, hidden: true },
  cascadeNodeEnv: { ...envOptions.cascadeNodeEnv, hidden: true },
  autoCascadeEnv: { ...envOptions.autoCascadeEnv, hidden: true },
  quietEnv: { ...envOptions.quietEnv, hidden: true },
} as const satisfies Options;

export type SharedArgs = Args<typeof sharedOptions>;

export function buildEnvReaderOptionArgs(argv: EnvReaderOptions): string[] {
  const args: string[] = [];
  for (const key of Object.keys(envOptions) as (keyof typeof envOptions)[]) {
    const value = argv[key];
    if (value === undefined) continue;

    const option = `--${key.replaceAll(/[A-Z]/g, (character) => `-${character.toLowerCase()}`)}`;
    args.push(value === true ? option : `${option}=${value}`);
  }
  if (argv.silent === true && argv.quietEnv === undefined) args.push('--quiet-env');
  return args;
}
