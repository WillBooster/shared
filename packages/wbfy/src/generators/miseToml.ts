import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';

import { parseDocument } from '@willbooster/toml';
import semver from 'semver';
import { z } from 'zod';

import releaseAgeGate from '../../configs/releaseAgeGate.json' with { type: 'json' };
import { logger } from '../logger.js';
import type { PackageConfig } from '../packageConfig.js';
import { fsUtil } from '../utils/fsUtil.js';
import { spawnAndReturnStdout } from '../utils/spawnUtil.js';
import { planBunImageUpdates } from './bunImage.js';

export const minimumBunVersion = '1.5.0';

export const minimumPinnedNodeVersion = '26.15.1';

/** Returns false, changing nothing, when Bun cannot be raised in mise.toml and the Docker images alike. */
export async function generateMiseToml(config: PackageConfig): Promise<boolean> {
  return logger.bestEffortFunction('generateMiseToml', async () => {
    const miseTomlPath = path.resolve(config.dirPath, 'mise.toml');
    const document = parseDocument(readMiseToml(miseTomlPath));
    const pin = async (tool: string, selector = tool, minimum?: string, age?: number): Promise<string> => {
      const key = ['tools', tool];
      const existing = z.string().optional().safeParse(document.getIn(key));
      assert.ok(
        existing.success,
        `Unsupported tools.${tool} in mise.toml. Converting it to a version string removes its options. Preserve required setup commands and platform restrictions separately before converting it.`
      );
      const version = await pinLatestToolVersion(selector, existing.data, config.dirPath, minimum, age);
      if (version !== existing.data) document.setIn(key, version);
      return version;
    };
    await pin('node', `node@${semver.major(minimumPinnedNodeVersion)}`, minimumPinnedNodeVersion);
    const bun = await pin('bun', 'bun', undefined, releaseAgeGate.days);
    if (fs.existsSync(path.resolve(config.dirPath, 'fnox.toml'))) await pin('fnox');

    // Planned before any write, so that an image that cannot follow leaves the Bun of mise.toml unchanged too.
    assert.ok(
      semver.valid(bun) && semver.gte(bun, minimumBunVersion),
      `wbfy requires Bun >= ${minimumBunVersion}, but mise offers only ${bun}. A release is offered ${releaseAgeGate.days} days after its publication.`
    );
    const dockerfiles = await planBunImageUpdates(config.dirPath, bun);
    // mise.toml comes last, because a failed write must not leave an image behind it.
    for (const [filePath, dockerfile] of dockerfiles) {
      assert.ok(await fsUtil.writeFileConfined(filePath, dockerfile), `Could not update the Bun image in ${filePath}.`);
    }
    await fsUtil.generateFile(miseTomlPath, document.toString());
  });
}

export async function pinLatestToolVersion(
  tool: string,
  version: string | undefined,
  cwd: string,
  minimumVersion?: string,
  minimumReleaseAgeDays?: number
): Promise<string> {
  // Resolve independently of the target's trust state and tool aliases.
  const resolvedVersion = await spawnAndReturnStdout(
    'mise',
    [
      '--no-config',
      'latest',
      ...(minimumReleaseAgeDays === undefined ? [] : ['--minimum-release-age', `${minimumReleaseAgeDays}d`]),
      tool,
    ],
    cwd
  );
  // A cached release listing can lag behind another machine that already updated the pin.
  const candidates = [resolvedVersion, version, minimumVersion].filter(
    (candidate): candidate is string => typeof candidate === 'string' && semver.valid(candidate) !== null
  );
  return semver.rsort(candidates)[0] ?? version ?? 'latest';
}

function readMiseToml(miseTomlPath: string): string {
  try {
    return fs.readFileSync(miseTomlPath, 'utf8');
  } catch (error) {
    // Only a repository without mise.toml starts from an empty configuration; an unreadable file
    // (e.g. permissions) must abort instead of being overwritten with generated settings.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}
