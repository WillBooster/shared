import fs from 'node:fs';
import path from 'node:path';

import { ignoreError } from '@willbooster/shared-lib/src';
import fg from 'fast-glob';
import packlist from 'npm-packlist';
import { z } from 'zod';

const entryPointFields = ['bin', 'browser', 'exports', 'main', 'module', 'types', 'typings'] as const;

const manifestSchema = z.looseObject({
  files: z.array(z.string()).optional(),
  name: z.string(),
  private: z.literal(false).optional(),
});
type Manifest = z.infer<typeof manifestSchema>;

/** Returns the public package that names targetPath, or a file below it, in its package.json as something it ships. */
export async function findPackageShipping(
  targetPath: string,
  rootDirPath: string | undefined
): Promise<string | undefined> {
  for (const dirPath of listAncestorDirPaths(targetPath, rootDirPath)) {
    const manifest = readPublicManifest(dirPath);
    if (!manifest) continue;
    const shippedFilePaths = [
      ...(await listPackedFilePaths(manifest, dirPath)),
      ...listEntryPointFilePaths(manifest, dirPath),
    ];
    if (shippedFilePaths.some((filePath) => filePath === targetPath || filePath.startsWith(targetPath + path.sep))) {
      return manifest.name;
    }
  }
}

/** An outer package can ship files of a nested one, so the closest package.json is not enough. */
function listAncestorDirPaths(targetPath: string, rootDirPath: string | undefined): string[] {
  const dirPaths: string[] = [];
  let dirPath = path.dirname(targetPath);
  while (true) {
    dirPaths.push(dirPath);
    const parentDirPath = path.dirname(dirPath);
    const isRoot = rootDirPath !== undefined && ignoreError(() => fs.realpathSync(dirPath)) === rootDirPath;
    if (isRoot || parentDirPath === dirPath) return dirPaths;
    dirPath = parentDirPath;
  }
}

function readPublicManifest(dirPath: string): Manifest | undefined {
  return ignoreError(
    () => manifestSchema.safeParse(JSON.parse(fs.readFileSync(path.join(dirPath, 'package.json'), 'utf8'))).data
  );
}

async function listPackedFilePaths(manifest: Manifest, dirPath: string): Promise<string[]> {
  // Without `files`, npm packs nearly everything, and nothing could be cleaned up in such a package.
  const packageJson = manifest.files ? manifest : { ...manifest, files: [] };
  const tree = { edgesOut: new Map(), isProjectRoot: true, package: packageJson, path: dirPath };
  const files = await packlist(tree as unknown as Parameters<typeof packlist>[0]);
  return files.map((file) => path.join(dirPath, file));
}

/** npm packs only some of these by itself, but a package that names one cannot be used without it. */
function listEntryPointFilePaths(manifest: Manifest, dirPath: string): string[] {
  const patterns = entryPointFields
    .flatMap((field) => listStrings(manifest[field]))
    .map((target) => path.posix.normalize(target))
    // `*` in the target of an export also stands for slashes, and `main` can leave out the extension.
    .flatMap((target) => [target.replaceAll('*', '{*,**/*}'), `${target}.{js,cjs,mjs,json}`]);
  return fg.sync(patterns, { absolute: true, cwd: dirPath, dot: true, ignore: ['**/node_modules/**'] });
}

function listStrings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  return value && typeof value === 'object' ? Object.values(value).flatMap((child) => listStrings(child)) : [];
}
