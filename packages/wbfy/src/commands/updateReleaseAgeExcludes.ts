import fs from 'node:fs';
import path from 'node:path';

import { readBunReleaseAgeExcludes, updateBunReleaseAgeExcludes } from '../generators/bunfig.js';
import type { PackageConfig } from '../packageConfig.js';
import { fsUtil } from '../utils/fsUtil.js';
import { isInHousePackage } from '../utils/inHousePackages.js';

/**
 * Refreshes only the release-age excludes in the bunfig.toml of the repository root `dirPath`, adding those of
 * `packageNames` that are in-house. Prints the classification as one JSON line for the calling program.
 */
export async function updateReleaseAgeExcludes(dirPath: string, packageNames: string[]): Promise<void> {
  const filePath = path.resolve(dirPath, 'bunfig.toml');
  if (!(await fsUtil.isConfinedWritablePath(filePath))) {
    throw new Error(`${filePath} is a symlink or resolves outside the repository.`);
  }
  const packageJson = JSON.parse(
    fs.readFileSync(path.resolve(dirPath, 'package.json'), 'utf8')
  ) as PackageConfig['packageJson'];
  const inHouse: string[] = [];
  const thirdParty: string[] = [];
  for (const packageName of new Set(packageNames)) {
    ((await isInHousePackage(packageName)) ? inHouse : thirdParty).push(packageName);
  }
  const doesContainSubPackageJsons = fs.globSync('packages/*/package.json', { cwd: dirPath }).length > 0;
  await updateBunReleaseAgeExcludes({ dirPath, doesContainSubPackageJsons, packageJson }, inHouse);
  const excludes = readBunReleaseAgeExcludes(dirPath);
  const missing = inHouse.filter((packageName) => !excludes?.includes(packageName));
  if (missing.length > 0) {
    throw new Error(`${filePath} has no release-age gate to exempt ${missing.join(', ')} from.`);
  }
  // The build removes console.log calls.
  process.stdout.write(`${JSON.stringify({ inHouse, thirdParty })}\n`);
}
