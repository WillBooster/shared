import fs from 'node:fs';
import path from 'node:path';

import merge from 'deepmerge';
import { z } from 'zod';

import { logger } from '../logger.js';
import type { PackageConfig } from '../packageConfig.js';
import { runWithConcurrencyLimit } from '../utils/concurrencyLimit.js';
import { fsUtil } from '../utils/fsUtil.js';
import { overwriteMerge } from '../utils/mergeUtil.js';

/**
 * Conventional Commits parsing on top of the plugins' bundled Angular preset, shared by the commit
 * analyzer and the release notes generator so that a `type!:` header both bumps the major version
 * and appears in the notes. The `conventionalcommits` preset is not used because
 * repositories may still have `@semantic-release/release-notes-generator` 14, whose
 * `conventional-changelog-writer` v8 cannot render with `conventional-changelog-conventionalcommits` v10.
 */
const parserOpts = {
  headerPattern: String.raw`^(\w*)(?:\((.*)\))?!?: (.*)$`,
  breakingHeaderPattern: String.raw`^(\w*)(?:\((.*)\))?!: (.*)$`,
  noteKeywords: ['BREAKING CHANGE', 'BREAKING-CHANGE'],
  // The conventionalcommits pattern, unlike the Angular one, does not release on `git revert -m`'s
  // `This reverts commit <hash>, reversing`. `(?i:…)` stands in for its `i` flag, which a JSON string cannot carry.
  revertPattern: String.raw`^(?i:(?:Revert|revert:)\s"?([\s\S]+?)"?\s*This reverts commit (\w*)\.)`,
};

const managedPluginOptions: Record<string, Record<string, unknown>> = {
  '@semantic-release/commit-analyzer': { parserOpts },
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
