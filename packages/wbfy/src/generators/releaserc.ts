import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import merge from 'deepmerge';
import { z } from 'zod';

import { logger } from '../logger.js';
import type { PackageConfig } from '../packageConfig.js';
import { runWithConcurrencyLimit } from '../utils/concurrencyLimit.js';
import { fsUtil } from '../utils/fsUtil.js';
import { overwriteMerge } from '../utils/mergeUtil.js';

// Squash titles allow parentheses in scopes. Both patterns must stop at the first "): " or ")!: "
// so the breaking pattern cannot take a later marker from the subject.
const scope = String.raw`(?:(?!\)!?: ).)*`;
const typeAndScope = String.raw`^(\w*)(?:\((${scope})\))?`;

// The conventionalcommits v10 preset cannot render with the v8 writer in release-notes-generator 14.
const parserOpts = {
  headerPattern: `${typeAndScope}!?: (.*)$`,
  breakingHeaderPattern: `${typeAndScope}!: (.*)$`,
  noteKeywords: ['BREAKING CHANGE', 'BREAKING-CHANGE'],
  // The conventionalcommits pattern, unlike the Angular one, does not release on `git revert -m`'s
  // `This reverts commit <hash>, reversing`. `(?i:…)` stands in for its `i` flag, which a JSON string cannot carry.
  revertPattern: String.raw`^(?i:(?:Revert|revert:)\s"?([\s\S]+?)"?\s*This reverts commit (\w*)\.)`,
};

const releaseRules = [
  { breaking: true, release: 'major' },
  { type: 'revert', release: 'patch' },
];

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

// Replaces @semantic-release/npm, whose npm CLI bundles a vulnerable tar.
const npmPublishPlugin = '@willbooster/wb';

const pluginsSchema = z.array(z.union([z.string(), z.tuple([z.string(), z.record(z.string(), z.unknown())])]));

export async function generateReleaserc(rootConfig: PackageConfig): Promise<void> {
  return logger.functionIgnoringException('generateReleaserc', async () => {
    const filePath = path.resolve(rootConfig.dirPath, '.releaserc.json');
    if (!fs.existsSync(filePath)) return;

    const settings = z.record(z.string(), z.unknown()).parse(JSON.parse(await fs.promises.readFile(filePath, 'utf8')));
    if (settings.plugins === undefined) return;

    settings.plugins = pluginsSchema.parse(settings.plugins).map((pluginEntry) => {
      const [plugin, oldConfig = {}] = typeof pluginEntry === 'string' ? [pluginEntry] : pluginEntry;
      if (plugin === '@semantic-release/npm') {
        return typeof pluginEntry === 'string' ? npmPublishPlugin : [npmPublishPlugin, oldConfig];
      }
      const managedOptions = managedPluginOptions[plugin];
      if (!managedOptions) return pluginEntry;

      const { preset: _preset, ...otherConfig } = oldConfig;
      if (plugin === '@semantic-release/commit-analyzer') {
        otherConfig.releaseRules = withReleaseDefaults(otherConfig.releaseRules);
      }
      return [plugin, merge.all([otherConfig, managedOptions], { arrayMerge: overwriteMerge })];
    });
    const newContent = JSON.stringify(settings, undefined, 2);
    await runWithConcurrencyLimit(() => fsUtil.generateFile(filePath, newContent));
  });
}

function withReleaseDefaults(value: unknown): unknown[] {
  const rules = z.array(z.unknown()).default([]).parse(value);
  return [...rules, ...releaseRules.filter((rule) => !rules.some((current) => isDeepStrictEqual(current, rule)))];
}
