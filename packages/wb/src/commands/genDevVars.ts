import fs from 'node:fs';
import path from 'node:path';

import { writeFileAtomicSync } from '@willbooster/shared-lib-node/src';
import type { ArgumentsCamelCase, Argv, CommandModule, InferredOptionTypes } from 'yargs';

import { findSelfProjectOrExit } from '../project.js';
import type { sharedOptionsBuilder } from '../sharedOptionsBuilder.js';
import { resolveCloudflareMode, resolveLocalCloudflareConfig } from '../utils/cloudflareConfig.js';
import { colorize } from '../utils/colorize.js';
import { resolveDeclaredSecrets } from '../utils/workerSecrets.js';

// A locally served Worker reads the values of its declared secrets from a .dev.vars file next to
// its config file in preference to its process environment, from which Wrangler would also let
// any variable named like a config value replace it. This command bridges the fnox-managed values
// to that file.
const builder = {} as const;

type GenDevVarsCommandOptions = InferredOptionTypes<typeof builder & typeof sharedOptionsBuilder>;
type GenDevVarsCommandArgv = ArgumentsCamelCase<GenDevVarsCommandOptions & { path?: string }>;

export const genDevVarsCommand: CommandModule<unknown, GenDevVarsCommandOptions> = {
  command: 'gen-dev-vars [path]',
  describe:
    'Generate a .dev.vars file for a locally served Worker: the secrets cloudflare.config.ts declares with bindings.secret(), with their values from fnox or the environment.',
  builder: (yargs) =>
    yargs.positional('path', {
      description:
        'Output path of the generated file (default: .dev.vars.<mode>, which the local runtime reads for that mode).',
      type: 'string',
    }) as unknown as Argv<GenDevVarsCommandOptions>,
  async handler(argv: GenDevVarsCommandArgv) {
    const project = findSelfProjectOrExit(argv);

    const mode = resolveCloudflareMode(project);
    const secretNames = resolveLocalCloudflareConfig(project, mode)?.secretNames ?? [];
    const { secrets } = resolveDeclaredSecrets(argv, project, secretNames);
    const lines = Object.entries(secrets)
      .toSorted(([a], [b]) => a.localeCompare(b))
      .map(([key, value]) => `${key}=${quoteDotenvValue(key, value)}`);
    const outputPath = path.resolve(project.dirPath, argv.path ?? `.dev.vars.${mode}`);
    if (argv.dryRun) {
      console.info(colorize('cyan', `Would generate ${outputPath} with ${lines.length} declared secrets.`));
      return;
    }

    const content = lines.join('\n') + '\n';
    // Servers on caller-chosen state directories read this file while a regular start of the mode
    // may regenerate it, so it changes only atomically and only when its content does.
    if (!fs.existsSync(outputPath) || fs.readFileSync(outputPath, 'utf8') !== content) {
      writeFileAtomicSync(outputPath, content);
    }
    console.info(colorize('green', `Generated ${outputPath} with ${lines.length} declared secrets.`));
  },
};

/**
 * Quote the value of `key` for .dev.vars, which the local Worker runtime reads with the `dotenv` package.
 * Its rules differ from those of `parseEnv` in `node:util`, so a round trip through the latter
 * proves nothing: `dotenv` takes single-quoted and backtick-quoted values literally except that it
 * turns a CR into a LF, and in double quotes it only turns `\n` and `\r` into a LF and a CR.
 * After a trailing backslash it can miss the closing quote and read on into the following lines.
 */
export function quoteDotenvValue(key: string, value: string): string {
  if (!/^[\w.-]+$/.test(key)) {
    throw new Error(`The secret name ${key} cannot be written to .dev.vars: the Worker runtime would skip its line.`);
  }
  if (!value.endsWith('\\')) {
    if (!/['\r]/.test(value)) return `'${value}'`;
    if (!/[`\r]/.test(value)) return `\`${value}\``;
    if (!/"|\\[nr]/.test(value)) {
      return `"${value.replaceAll('\n', String.raw`\n`).replaceAll('\r', String.raw`\r`)}"`;
    }
  }
  throw new Error(`The value of ${key} cannot be losslessly serialized into .dev.vars; simplify its quoting.`);
}
