import semver from 'semver';

import type { PackageConfig } from '../packageConfig.js';

const oldestBlitzNextMajor = 15;

/** The Next.js major version that a Blitz package declares, which wbfy keeps. `undefined` for other packages. */
export function getBlitzNextMajor(config: PackageConfig): number | undefined {
  if (!config.depending.blitz) return;
  const { dependencies, devDependencies } = config.packageJson ?? {};
  const declaredVersion = dependencies?.next ?? devDependencies?.next;
  const declaredMajor =
    declaredVersion && semver.validRange(declaredVersion) ? semver.minVersion(declaredVersion)?.major : undefined;
  return Math.max(declaredMajor ?? oldestBlitzNextMajor, oldestBlitzNextMajor);
}
