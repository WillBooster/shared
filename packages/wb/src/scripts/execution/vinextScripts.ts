import type { Project } from '../../project.js';
import { findCloudflareConfigPath } from '../../utils/cloudflareConfig.js';
import { getEnsuredPort } from '../../utils/port.js';
import type { ScriptArgv } from '../scriptOptions.js';
import { BaseScripts } from './baseScripts.js';
import {
  buildCloudflareBuiltStartCommands,
  buildCloudflareDevCommands,
  getViteExecutable,
} from './cloudflareCommands.js';

/**
 * A collection of scripts for executing vinext (Next.js on Vite) apps, which target Cloudflare Workers
 * when the package holds a `cloudflare.config.ts` and Node.js otherwise.
 * Note that `YARN zzz` is replaced with `yarn zzz` or `node_modules/.bin/zzz`.
 */
class VinextScripts extends BaseScripts {
  constructor() {
    super(true);
  }

  protected override startDevProtected(project: Project, argv: ScriptArgv): string {
    if (findCloudflareConfigPath(project)) return buildCloudflareDevCommands(project, argv).join(' && ');
    // Vite otherwise moves to the next port when this one is taken, away from the origin wb derived.
    return `YARN ${getViteExecutable(project)} dev --port ${getEnsuredPort(project)} --strictPort ${argv.normalizedArgsText ?? ''}`.trim();
  }

  protected override buildDefaultProductionStartCommands(project: Project, argv: ScriptArgv): string[] {
    if (findCloudflareConfigPath(project)) return buildCloudflareBuiltStartCommands(project, argv);
    return [
      project.buildCommand,
      `YARN vinext start --port ${getEnsuredPort(project)} ${argv.normalizedArgsText ?? ''}`.trim(),
    ];
  }
}

export const vinextScripts = new VinextScripts();
