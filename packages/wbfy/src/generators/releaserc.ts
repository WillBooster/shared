import fs from 'node:fs';
import path from 'node:path';

import merge from 'deepmerge';

import { logger } from '../logger.js';
import type { PackageConfig } from '../packageConfig.js';
import { runWithConcurrencyLimit } from '../utils/concurrencyLimit.js';
import { fsUtil } from '../utils/fsUtil.js';
import { overwriteMerge } from '../utils/mergeUtil.js';

/**
 * Conventional Commits parsing on top of the plugins' bundled Angular preset, shared by the commit
 * analyzer and the release notes generator so that a `type!:` header both bumps the major version
 * and appears in the notes. The `conventionalcommits` preset is not used because
 * `conventional-changelog-conventionalcommits` v10 cannot render with the
 * `conventional-changelog-writer` v8 that `@semantic-release/release-notes-generator` 14 depends on.
 */
const parserOpts = {
  headerPattern: String.raw`^(\w*)(?:\((.*)\))?!?: (.*)$`,
  breakingHeaderPattern: String.raw`^(\w*)(?:\((.*)\))?!: (.*)$`,
  noteKeywords: ['BREAKING CHANGE', 'BREAKING-CHANGE'],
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

export async function generateReleaserc(rootConfig: PackageConfig): Promise<void> {
  return logger.functionIgnoringException('generateReleaserc', async () => {
    const filePath = path.resolve(rootConfig.dirPath, '.releaserc.json');
    if (!fs.existsSync(filePath)) return;

    const settings = JSON.parse(await fs.promises.readFile(filePath, 'utf8')) as {
      plugins?: (string | [string, Record<string, unknown>])[];
    };
    const plugins = settings.plugins ?? [];
    for (const [i, pluginEntry] of plugins.entries()) {
      const [plugin, oldConfig = {}] = Array.isArray(pluginEntry) ? pluginEntry : [pluginEntry];
      const managedOptions = managedPluginOptions[plugin];
      if (!managedOptions) continue;

      const { preset: _preset, ...otherConfig } = oldConfig;
      plugins[i] = [
        plugin,
        merge.all<Record<string, unknown>>([otherConfig, managedOptions], { arrayMerge: overwriteMerge }),
      ];
    }
    const newContent = JSON.stringify(settings, undefined, 2);
    await runWithConcurrencyLimit(() => fsUtil.generateFile(filePath, newContent));
  });
}
