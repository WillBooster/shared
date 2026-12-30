import fs from 'node:fs';
import path from 'node:path';

import merge from 'deepmerge';
import { z } from 'zod';

import { logger } from '../logger.js';
import type { PackageConfig } from '../packageConfig.js';
import { runWithConcurrencyLimit } from '../utils/concurrencyLimit.js';
import { fsUtil } from '../utils/fsUtil.js';
import { overwriteMerge } from '../utils/mergeUtil.js';

const typeAndScope = String.raw`^(\w*)(?:\(([^)]*)\))?`;

// The conventionalcommits v10 preset cannot render with the v8 writer in release-notes-generator 14.
const parserOpts = {
  headerPattern: `${typeAndScope}!?: (.*)$`,
  breakingHeaderPattern: `${typeAndScope}!: (.*)$`,
  noteKeywords: ['BREAKING CHANGE', 'BREAKING-CHANGE'],
  // The conventionalcommits pattern, unlike the Angular one, does not release on `git revert -m`'s
  // `This reverts commit <hash>, reversing`. `(?i:…)` stands in for its `i` flag, which a JSON string cannot carry.
  revertPattern: String.raw`^(?i:(?:Revert|revert:)\s"?([\s\S]+?)"?\s*This reverts commit (\w*)\.)`,
};

const managedPluginOptions: Record<string, Record<string, unknown>> = {
  '@semantic-release/commit-analyzer': {
    parserOpts,
    releaseRules: [
      { breaking: true, release: 'major' },
      { type: 'revert', release: 'patch' },
    ],
  },
  '@semantic-release/release-notes-generator': { parserOpts },
  '@semantic-release/github': {
    // cf. https://github.com/semantic-release/semantic-release/issues/2204#issuecomment-1508417704
    successCommentCondition: false,
    failCommentCondition: false,
    labels: false,
    releasedLabels: false,
  },
};

const pluginsSchema = z.array(z.union([z.string(), z.tuple([z.string(), z.record(z.string(), z.unknown())])]));

export async function generateReleaserc(rootConfig: PackageConfig): Promise<void> {
  return logger.functionIgnoringException('generateReleaserc', async () => {
    const filePath = path.resolve(rootConfig.dirPath, '.releaserc.json');
    if (!fs.existsSync(filePath)) return;

    const settings = z.record(z.string(), z.unknown()).parse(JSON.parse(await fs.promises.readFile(filePath, 'utf8')));
    if (settings.plugins === undefined) return;

    settings.plugins = pluginsSchema.parse(settings.plugins).map((pluginEntry) => {
      const [plugin, oldConfig = {}] = typeof pluginEntry === 'string' ? [pluginEntry] : pluginEntry;
      const managedOptions = managedPluginOptions[plugin];
      if (!managedOptions) return pluginEntry;

      const { preset: _preset, ...otherConfig } = oldConfig;
      return [plugin, merge.all([otherConfig, managedOptions], { arrayMerge: overwriteMerge })];
    });
    const newContent = JSON.stringify(settings, undefined, 2);
    await runWithConcurrencyLimit(() => fsUtil.generateFile(filePath, newContent));
  });
}
