// The licenses of the bundled packages require every copy of their code to carry the license texts.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { defineCommand, runCli } from '@willbooster/args';
import { z } from 'zod';

const sourceMapPrefix = '//# sourceMappingURL=data:application/json;charset=utf-8;base64,';
const packageJsonSchema = z.object({ name: z.string(), version: z.string() });
type BundledPackage = z.infer<typeof packageJsonSchema> & { dirPath: string };

await runCli(
  defineCommand({
    name: 'build',
    description: 'Build a published CLI together with the license texts of the packages that its bundle contains.',
    options: {
      input: { type: 'string', multiple: true, default: [], description: 'Entry point, by default that of build-ts' },
      outDir: { type: 'string', alias: 'o', default: 'dist', description: 'Output directory' },
    },
    async run({ input, outDir }) {
      const inputArgs = input.map((filePath) => `--input=${filePath}`);
      execFileSync('bun', ['build-ts', 'app', ...inputArgs, `--out-dir=${outDir}`], { stdio: 'inherit' });
      const outDirPath = path.resolve(outDir);
      await writeFile(path.join(outDirPath, 'THIRD-PARTY-NOTICES.txt'), await createNotices(outDirPath));
    },
  })
);

async function createNotices(outDirPath: string): Promise<string> {
  const packages = new Map<string, BundledPackage>();
  for (const sourcePath of await findBundledSourcePaths(outDirPath)) {
    const bundledPackage = findOwningPackage(path.dirname(sourcePath));
    if (bundledPackage) packages.set(bundledPackage.dirPath, bundledPackage);
  }
  packages.delete(realpathSync('.'));
  const sections = await Promise.all(
    [...packages.values()].map(async ({ dirPath, name, version }) => {
      const allFileNames = await readdir(dirPath);
      const fileNames = allFileNames.filter((file) => /^(?:licen[cs]e|copying|notice)/iu.test(file)).toSorted();
      if (fileNames.length === 0) throw new Error(`${name}@${version} is bundled but contains no license file.`);
      const texts = await Promise.all(fileNames.map((file) => readFile(path.join(dirPath, file), 'utf8')));
      return `${name} ${version}\n\n${texts.map((text) => text.trim()).join('\n\n')}\n`;
    })
  );
  return `The files in this directory contain code of the following packages.\n\n${sections
    .toSorted((a, b) => a.localeCompare(b))
    .join(`\n${'='.repeat(100)}\n\n`)}`;
}

async function findBundledSourcePaths(outDirPath: string): Promise<string[]> {
  const sourcePaths: string[] = [];
  for (const fileName of await readdir(outDirPath, { recursive: true })) {
    if (!fileName.endsWith('.js')) continue;
    const filePath = path.join(outDirPath, fileName);
    const bundle = await readFile(filePath, 'utf8');
    const encodedMap = bundle.split(sourceMapPrefix)[1];
    // The bundler adds no source map to an entry point that only re-exports a shared chunk.
    if (!encodedMap) continue;
    const { sources } = z
      .object({ sources: z.array(z.string()) })
      .parse(JSON.parse(Buffer.from(encodedMap.trim(), 'base64').toString()));
    // The bundler also lists virtual modules of its own, which are no files.
    sourcePaths.push(...sources.map((source) => path.resolve(path.dirname(filePath), source)).filter(existsSync));
  }
  if (sourcePaths.length === 0) throw new Error(`Expected inline source maps in ${outDirPath}.`);
  return sourcePaths;
}

function findOwningPackage(dirPath: string): BundledPackage | undefined {
  const packageJsonPath = path.join(dirPath, 'package.json');
  if (existsSync(packageJsonPath)) {
    // A directory of a package can hold a package.json that only sets the module type.
    const { data } = packageJsonSchema.safeParse(JSON.parse(readFileSync(packageJsonPath, 'utf8')));
    if (data) return { ...data, dirPath: realpathSync(dirPath) };
  }
  const parentDirPath = path.dirname(dirPath);
  return parentDirPath === dirPath ? undefined : findOwningPackage(parentDirPath);
}
