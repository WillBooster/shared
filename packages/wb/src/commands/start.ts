import { defineCommand } from '@willbooster/args';

import { findDescendantProjects } from '../project.js';
import type { BaseScripts } from '../scripts/execution/baseScripts.js';
import { httpServerScripts } from '../scripts/execution/httpServerScripts.js';
import { plainAppScripts } from '../scripts/execution/plainAppScripts.js';
import { dependsOnHttpServerPackage, selectFrameworkScripts } from '../scripts/execution/selectScripts.js';
import { runWithSpawn } from '../scripts/run.js';
import { normalizeArgs, type ScriptArgv, scriptOptions } from '../scripts/scriptOptions.js';
import { sharedOptions } from '../sharedOptions.js';
import { colorize } from '../utils/colorize.js';

const options = {
  ...scriptOptions,
  mode: {
    description: 'Start mode: dev[elopment] (default) | staging | docker | docker-debug | test',
    type: 'string',
    alias: 'm',
  },
} as const;

export const startCommand = defineCommand({
  name: 'start',
  description: 'Start app',
  epilogue:
    "Use '--' to stop wb option parsing and forward the remaining arguments to the underlying app command. Example: wb start -- --host 0.0.0.0",
  options: { ...sharedOptions, ...options },
  positionals: {
    args: {
      type: 'string',
      variadic: true,
      secret: true,
      named: true,
      alias: 'a',
      description:
        'Arguments for the underlying app command (for flags starting with -, omit -a/--args and pass them after --)',
    },
  },
  async run(args) {
    const argv: typeof args & ScriptArgv = args;
    normalizeArgs(argv);

    const projects = await findDescendantProjects(argv);
    if (!projects) {
      console.error(colorize('red', 'No project found.'));
      process.exit(1);
    }

    for (const project of projects.descendants) {
      const deps = project.packageJson.dependencies ?? {};
      const devDeps = project.packageJson.devDependencies ?? {};
      let scripts: BaseScripts | undefined = selectFrameworkScripts(project);
      if (!scripts) {
        if (
          dependsOnHttpServerPackage(project) ||
          (project.hasDockerfile && /EXPOSE\s+8080/.test(project.dockerfile))
        ) {
          scripts = httpServerScripts;
        } else if (deps['build-ts'] || devDeps['build-ts']) {
          scripts = plainAppScripts;
        } else {
          continue;
        }
      }
      console.info(`Running "start" for ${project.name} ...`);

      switch (argv.mode ?? 'dev') {
        case 'dev':
        case 'development': {
          process.env.WB_ENV ||= 'development';
          await runWithSpawn(await scripts.startDev(project, argv), project, argv);
          break;
        }
        case 'staging': {
          process.env.WB_ENV ||= 'staging';
          await runWithSpawn(await scripts.startProduction(project, argv), project, argv);
          break;
        }
        case 'docker': {
          process.env.WB_ENV ||= 'staging';
          await runWithSpawn(await scripts.startDocker(project, argv), project, argv);
          break;
        }
        case 'docker-debug': {
          process.env.WB_ENV ||= 'staging';
          argv.normalizedArgsText = `'/bin/bash'`;
          await runWithSpawn(await scripts.startDocker(project, argv), project, argv);
          break;
        }
        case 'test': {
          process.env.WB_ENV ||= 'test';
          const script = await scripts.startTest(project, argv);
          await runWithSpawn(script, project, argv);
          break;
        }
        default: {
          throw new Error(`Unknown start mode: ${argv.mode}`);
        }
      }
    }
  },
});
