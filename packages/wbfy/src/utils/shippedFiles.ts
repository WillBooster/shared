import fs from 'node:fs';
import path from 'node:path';

import PackageJson from '@npmcli/package-json';
import packlist from 'npm-packlist';
import { z } from 'zod';

const entryPointFields = ['bin', 'browser', 'exports', 'imports', 'main', 'module', 'types', 'typings'] as const;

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
  for (const dirPath of [...listRepositoryDirPaths(realTargetPath), ...listPackageDirPathsIn(realTargetPath)]) {
    const manifest = await readPublicManifest(dirPath);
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

function listPackageDirPathsIn(targetPath: string): string[] {
  if (!fs.lstatSync(targetPath).isDirectory()) return [];
  return fs
    .readdirSync(targetPath, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.name === 'package.json' && !entry.parentPath.split(path.sep).includes('node_modules'))
    .map((entry) => entry.parentPath);
}

async function readPublicManifest(dirPath: string): Promise<Manifest | undefined> {
  try {
    // npm-packlist expects these fields in the form that npm gives them.
    const { content } = await PackageJson.normalize(dirPath, { steps: ['bin', 'binDir', 'bundleDependencies'] });
    return manifestSchema.safeParse(content).data;
  } catch {
    return undefined;
  }
}

async function listShippedFilePaths(manifest: Manifest, dirPath: string): Promise<string[]> {
  const entryPoints = entryPointFields.flatMap((field) => listStrings(manifest[field]));
  if (!manifest.files && entryPoints.length === 0) return [];

  const tree = { edgesOut: new Map(), isProjectRoot: true, package: manifest, path: dirPath };
  const files = await packlist(tree as unknown as Parameters<typeof packlist>[0]);
  return (
    files
      // Without `files`, npm packs nearly everything, and nothing could be cleaned up in such a package.
      .filter(
        (file) => manifest.files !== undefined || entryPoints.some((entryPoint) => isEntryPoint(file, entryPoint))
      )
      .map((file) => path.join(dirPath, file))
  );
}

function isEntryPoint(file: string, entryPoint: string): boolean {
  // `*` in the target of an export also stands for slashes.
  const parts = path.posix.normalize(entryPoint).split('*');
  if (parts.length > 1) return file.startsWith(parts[0] ?? '') && file.endsWith(parts.at(-1) ?? '');
  // `main` can leave out the extension or name a directory.
  return ['', '.js', '.cjs', '.mjs', '.json', '/index.js'].some((ending) => file === `${parts[0]}${ending}`);
}

function listStrings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  return value && typeof value === 'object' ? Object.values(value).flatMap((child) => listStrings(child)) : [];
}
