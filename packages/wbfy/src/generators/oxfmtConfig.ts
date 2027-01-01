import path from 'node:path';

import { logger } from '../logger.js';
import type { PackageConfig } from '../packageConfig.js';
import { fsUtil } from '../utils/fsUtil.js';

export async function removeOxfmtConfig(config: PackageConfig): Promise<void> {
  return logger.functionIgnoringException('removeOxfmtConfig', async () => {
    // A `bun fmt` run without `--no-config` (e.g. one typed by hand) would otherwise layer this file
    // under the bunfig.toml `[fmt]` section.
    await fsUtil.removeConfined(path.resolve(config.dirPath, 'oxfmt.config.ts'));
  });
}
