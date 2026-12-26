import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';

import { parse as parseToml } from '@willbooster/toml';
import semver from 'semver';

import releaseAgeGate from '../../configs/releaseAgeGate.json' with { type: 'json' };
import { logger } from '../logger.js';
import type { PackageConfig } from '../packageConfig.js';
import { fsUtil } from '../utils/fsUtil.js';
import { spawnAndReturnStdout } from '../utils/spawnUtil.js';
import { setTomlTableValue } from '../utils/tomlUtil.js';
import { planBunImageUpdates } from './bunImage.js';

interface MiseToml {
  tools?: Record<string, unknown>;
}

export const minimumBunVersion = '1.5.0';

export const minimumPinnedNodeVersion = '26.15.1';

/** Returns false, changing nothing, when Bun cannot be raised in mise.toml and the Docker images alike. */
export async function generateMiseToml(config: PackageConfig): Promise<boolean> {
  return logger.bestEffortFunction('generateMiseToml', async () => {
    const miseTomlPath = path.resolve(config.dirPath, 'mise.toml');
    const content = readMiseToml(miseTomlPath);
    // A parse failure must abort: editing pins in a broken mise.toml would hide the breakage.
    const tools = (parseToml(content) as MiseToml).tools ?? {};

    const pins: Record<string, unknown> = {
      node: await pinLatestToolVersion(
        `node@${semver.major(minimumPinnedNodeVersion)}`,
        tools.node,
        config.dirPath,
        minimumPinnedNodeVersion
      ),
      bun: await pinLatestToolVersion('bun', tools.bun, config.dirPath, undefined, releaseAgeGate.days),
    };
    if (fs.existsSync(path.resolve(config.dirPath, 'fnox.toml'))) {
      pins.fnox = await pinLatestToolVersion('fnox', tools.fnox, config.dirPath);
    }

    let newContent = content;
    for (const [tool, version] of Object.entries(pins)) {
      if (version === tools[tool]) continue;
      assert.ok(typeof version === 'string', `The resolved ${tool} pin must be a version string.`);
      newContent = setTomlTableValue(newContent, 'tools', tool, version);
    }
    // Planned before any write, so that an image that cannot follow leaves the Bun of mise.toml unchanged too.
    assert.ok(
      typeof pins.bun === 'string' && semver.valid(pins.bun) && semver.gte(pins.bun, minimumBunVersion),
      `wbfy requires Bun >= ${minimumBunVersion}, but mise offers only ${String(pins.bun)}. A release is offered ${releaseAgeGate.days} days after its publication.`
    );
    const dockerfiles = await planBunImageUpdates(config.dirPath, pins.bun);
    // mise.toml comes last, because a failed write must not leave an image behind it.
    for (const [filePath, dockerfile] of dockerfiles) {
      assert.ok(await fsUtil.writeFileConfined(filePath, dockerfile), `Could not update the Bun image in ${filePath}.`);
    }
    await fsUtil.generateFile(miseTomlPath, newContent);
  });
}

export async function pinLatestToolVersion(
  tool: string,
  version: unknown,
  cwd: string,
  minimumVersion?: string,
  minimumReleaseAgeDays?: number
): Promise<unknown> {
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
