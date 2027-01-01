import fs from 'node:fs';
import path from 'node:path';

import { ignoreError } from '@willbooster/shared-lib/src';
import fg from 'fast-glob';
import { z } from 'zod';

const entryPointFields = ['bin', 'browser', 'exports', 'main', 'module', 'types', 'typings'] as const;

const manifestSchema = z.looseObject({
  files: z.array(z.string()).optional(),
  name: z.string(),
  private: z.literal(false).optional(),
});
type Manifest = z.infer<typeof manifestSchema>;

/**
 * Returns the public package that names targetPath, or a file below it, in the `files` or the entry points of its
 * package.json.
 */
export function findPackageShipping(targetPath: string, rootDirPath: string | undefined): string | undefined {
  for (const dirPath of listAncestorDirPaths(targetPath, rootDirPath)) {
    const manifest = readPublicManifest(dirPath);
    if (!manifest) continue;
    const isShipped = [...listShippedFilePaths(manifest, dirPath)].some(
      (filePath) => filePath === targetPath || filePath.startsWith(targetPath + path.sep)
    );
    if (isShipped) return manifest.name;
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

function listShippedFilePaths(manifest: Manifest, dirPath: string): Set<string> {
  const shippedFilePaths = new Set<string>();
  // As in npm, a later pattern overrides an earlier one.
  for (const pattern of manifest.files ?? []) {
    const isExcluding = pattern.startsWith('!');
    for (const filePath of expandPattern(isExcluding ? pattern.slice(1) : pattern, dirPath)) {
      if (isExcluding) shippedFilePaths.delete(filePath);
      else shippedFilePaths.add(filePath);
    }
  }
  for (const entryPoint of entryPointFields.flatMap((field) => listStrings(manifest[field]))) {
    // `*` in an export target also stands for slashes.
    for (const filePath of expandPattern(entryPoint.replaceAll('*', '{*,**/*}'), dirPath)) {
      shippedFilePaths.add(filePath);
    }
  }
  return shippedFilePaths;
}

function expandPattern(pattern: string, dirPath: string): string[] {
  const normalizedPattern = path.posix.normalize(pattern.replace(/^\/+/u, '')).replace(/\/$/u, '');
  if (normalizedPattern.startsWith('..')) return [];
  return fg.sync(
    normalizedPattern === '.'
      ? '**'
      : [normalizedPattern, `${normalizedPattern}/**`, `${normalizedPattern}.{js,cjs,mjs,json}`],
    {
      absolute: true,
      cwd: dirPath,
      dot: true,
      // npm packs neither these nor symbolic links.
      followSymbolicLinks: false,
      ignore: ['**/.git/**', '**/.npmrc', '**/node_modules/**'],
      // The pattern for the files below a directory fails on a file.
      suppressErrors: true,
    }
  );
}

function listStrings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  return value && typeof value === 'object' ? Object.values(value).flatMap((child) => listStrings(child)) : [];
}
