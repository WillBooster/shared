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
export async function findPackageShipping(targetPath: string): Promise<string | undefined> {
  // npm never packs a link, whereas a link above the file, or other upper and lower case, hides its real path.
  if (fs.lstatSync(targetPath).isSymbolicLink()) return;
  const realTargetPath = fs.realpathSync.native(targetPath);
  for (const dirPath of listRepositoryDirPaths(realTargetPath)) {
    const manifest = readPublicManifest(dirPath);
    if (!manifest) continue;
    const shippedFilePaths = await listShippedFilePaths(manifest, dirPath);
    if (
      shippedFilePaths.some((filePath) => filePath === realTargetPath || filePath.startsWith(realTargetPath + path.sep))
    ) {
      return manifest.name;
    }
  }
}

/** An outer package can ship files of a nested one, also when wbfy is applied to the nested one alone. */
function listRepositoryDirPaths(targetPath: string): string[] {
  const dirPaths: string[] = [];
  let dirPath = path.dirname(targetPath);
  while (true) {
    dirPaths.push(dirPath);
    const parentDirPath = path.dirname(dirPath);
    if (fs.existsSync(path.join(dirPath, '.git')) || parentDirPath === dirPath) return dirPaths;
    dirPath = parentDirPath;
  }
}

function readPublicManifest(dirPath: string): Manifest | undefined {
  return ignoreError(
    () => manifestSchema.safeParse(JSON.parse(fs.readFileSync(path.join(dirPath, 'package.json'), 'utf8'))).data
  );
}

async function listShippedFilePaths(manifest: Manifest, dirPath: string): Promise<string[]> {
  const packageJson = {
    ...manifest,
    // npm-packlist leaves these two to its caller. The files of bundled dependencies are of no interest here.
    bin: listStrings(manifest.bin).map((file) => path.posix.normalize(file)),
    bundleDependencies: [],
  };
  const tree = { edgesOut: new Map(), isProjectRoot: true, package: packageJson, path: dirPath };
  const files = await packlist(tree as unknown as Parameters<typeof packlist>[0]);
  const packedFilePaths = files.map((file) => path.join(dirPath, file));
  if (manifest.files) return packedFilePaths;

  // Without `files`, npm packs nearly everything, and nothing could be cleaned up in such a package.
  const entryPointFilePaths = new Set(listEntryPointFilePaths(manifest, dirPath));
  return packedFilePaths.filter((filePath) => entryPointFilePaths.has(filePath));
}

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
