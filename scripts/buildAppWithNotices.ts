// Builds a published CLI with `build-ts app`, passing the arguments on, and writes the license texts of the packages
// whose code the bundle contains, which their licenses require a copy to carry, next to it.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { z } from 'zod';

const sourceMapPrefix = '//# sourceMappingURL=data:application/json;charset=utf-8;base64,';
const packageJsonSchema = z.object({ name: z.string(), version: z.string() });
type BundledPackage = z.infer<typeof packageJsonSchema> & { dirPath: string };

const buildArgs = process.argv.slice(2);
const { values } = parseArgs({
  args: buildArgs,
  options: { 'out-dir': { type: 'string', short: 'o', default: 'dist' } },
  strict: false,
});
const outDirPath = path.resolve(z.string().parse(values['out-dir']));

execFileSync('bun', ['build-ts', 'app', ...buildArgs], { stdio: 'inherit' });
await writeFile(path.join(outDirPath, 'THIRD-PARTY-NOTICES.txt'), await createNotices());

async function createNotices(): Promise<string> {
  const packages = new Map<string, BundledPackage>();
  for (const sourcePath of await findBundledSourcePaths()) {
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

async function findBundledSourcePaths(): Promise<string[]> {
  const sourcePaths: string[] = [];
  for (const fileName of await readdir(outDirPath, { recursive: true })) {
    if (!fileName.endsWith('.js')) continue;
    const filePath = path.join(outDirPath, fileName);
    const bundle = await readFile(filePath, 'utf8');
    const encodedMap = bundle.split(sourceMapPrefix)[1];
    if (!encodedMap) throw new Error(`Expected an inline source map in ${filePath}.`);
    const { sources } = z
      .object({ sources: z.array(z.string()) })
      .parse(JSON.parse(Buffer.from(encodedMap.trim(), 'base64').toString()));
    // The bundler also lists virtual modules of its own, which are no files.
    sourcePaths.push(...sources.map((source) => path.resolve(path.dirname(filePath), source)).filter(existsSync));
  }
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
