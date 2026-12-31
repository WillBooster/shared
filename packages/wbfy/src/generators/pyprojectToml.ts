import fs from 'node:fs';
import path from 'node:path';

import { getGlobIgnore } from '@willbooster/shared-lib-node/src';
import { parse as parseToml, parseDocument } from '@willbooster/toml';
import fg from 'fast-glob';
import { z } from 'zod';

import { logger } from '../logger.js';
import type { PackageConfig } from '../packageConfig.js';
import { fsUtil } from '../utils/fsUtil.js';

const pyprojectSchema = z.object({
  tool: z.object({ uv: z.object({ 'no-build': z.unknown() }).partial().optional() }).optional(),
});

/**
 * Forbids uv to run the build code of third-party packages. Must finish before anything that can start uv
 * (`mise install`, lifecycle scripts, `uv add`).
 */
export async function generatePyprojectToml(config: PackageConfig): Promise<void> {
  return logger.functionIgnoringException('generatePyprojectToml', async () => {
    const filePaths = await fg.glob('**/pyproject.toml', {
      absolute: true,
      cwd: config.dirPath,
      dot: true,
      ignore: await getGlobIgnore(config.dirPath),
    });
    for (const filePath of filePaths) {
      await disableUvBuild(filePath);
    }
  });
}

async function disableUvBuild(filePath: string): Promise<void> {
  const content = await fsUtil.readFileConfinedIfExists(filePath);
  if (content === undefined) return;

  const uv = pyprojectSchema.parse(parseToml(content)).tool?.uv;
  if (!uv && !fs.existsSync(path.join(path.dirname(filePath), 'uv.lock'))) return;
  if (uv?.['no-build'] === false) {
    console.warn(
      `${filePath} sets \`no-build = false\`, so uv can run the build code of any package it installs. Remove the line and re-run wbfy with --force, and list the packages that need a build in \`no-binary-package\`.`
    );
  }
  if (uv?.['no-build'] !== undefined) return;

  const document = parseDocument(content);
  document.setIn(['tool', 'uv', 'no-build'], true);
  await fsUtil.generateFile(filePath, document.toString());
}
