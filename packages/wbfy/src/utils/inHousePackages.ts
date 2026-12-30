import fs from 'node:fs';
import path from 'node:path';

import { parse as parseJsonc } from '@willbooster/jsonc';
import { ignoreError, memoize, withRetry } from '@willbooster/shared-lib/src';
import { z } from 'zod';

import { workspacePackageNames } from './privatePackages.js';
import type { WorkspaceRootLike } from './workspaceUtil.js';

const IN_HOUSE_SCOPES = ['@willbooster/', '@willbooster-private/'];
const IN_HOUSE_MAINTAINER = 'exkazuu';
const packumentSchema = z.object({ maintainers: z.array(z.object({ name: z.string() })) });
const bunLockSchema = z.object({ packages: z.record(z.string(), z.tuple([z.string()]).rest(z.unknown())) });

export function hasInHouseScope(packageName: string): boolean {
  return IN_HOUSE_SCOPES.some((scope) => packageName.startsWith(scope));
}

/**
 * Whether the company alone can publish the package, which exempts it from the release-age gate.
 * `author` and `repository` never count: any publisher can write them. Only npm account holders become `maintainers`.
 * Each package is classified once per process, so a lookup that recovers later cannot contradict a reported result.
 */
export const isInHousePackage = memoize(async (packageName: string): Promise<boolean> => {
  if (hasInHouseScope(packageName)) return true;
  try {
    const maintainers = await withRetry(() => fetchMaintainers(packageName), { sleepMilliseconds: 1000 });
    return maintainers.length === 1 && maintainers[0] === IN_HOUSE_MAINTAINER;
  } catch (error) {
    console.warn(`Treating ${packageName} as third-party because its npm maintainers are unknown: ${String(error)}`);
    return false;
  }
});

async function fetchMaintainers(packageName: string): Promise<string[]> {
  const response = await fetch(`https://registry.npmjs.org/${encodeURIComponent(packageName)}`, {
    signal: AbortSignal.timeout(30_000),
  });
  // A package absent from the public registry has no maintainers there.
  if (response.status === 404) return [];
  if (!response.ok) throw new Error(`the npm registry responded with ${response.status}`);
  return packumentSchema.parse(await response.json()).maintainers.map(({ name }) => name);
}

/** The packages in the company's scopes that the workspace declares or its bun.lock resolves, transitive ones included. */
export function inHouseScopedDependencies(config: WorkspaceRootLike): string[] {
  return [...workspacePackageNames(config), ...lockedPackageNames(config.dirPath)].filter(hasInHouseScope);
}

function lockedPackageNames(dirPath: string): string[] {
  const filePath = path.resolve(dirPath, 'bun.lock');
  if (!fs.existsSync(filePath)) return [];
  // Bun regenerates a lockfile with conflict markers, which must not keep the names from other sources out.
  const lockfile = bunLockSchema.safeParse(ignoreError(() => parseJsonc(fs.readFileSync(filePath, 'utf8'))));
  // The key of an aliased dependency is its alias, while Bun gates the resolved `name@version`.
  return Object.values(lockfile.data?.packages ?? {}).map(([id]) => id.slice(0, id.indexOf('@', 1)));
}
