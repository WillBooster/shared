import { expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { z } from 'zod';

import { generatePackageJson } from '../../src/generators/packageJson.js';
import { disposeTypeScriptApi } from '../../src/utils/typescriptApi.js';
import { createConfig } from '../helpers/testConfig.js';

setDefaultTimeout(60_000);

test('preserves base dependencies used by nested tsconfigs when generating package.json', async () => {
  const dirPath = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'wbfy-nested-tsconfig-')));
  const packageDir = path.join(dirPath, 'packages/library');
  const packageJsonPath = path.join(dirPath, 'package.json');
  const packageJson = { devDependencies: { '@tsconfig/node-lts': '26.0.1', '@tsconfig/node-ts': '23.6.5' } };
  try {
    await fs.mkdir(packageDir, { recursive: true });
    await fs.writeFile(packageJsonPath, JSON.stringify(packageJson));
    await fs.writeFile(path.join(dirPath, 'tsconfig.json'), '{ "include": ["packages/*/src/**/*"] }');
    await fs.writeFile(
      path.join(packageDir, 'tsconfig.json'),
      '{ /* configuration */ "extends": "@tsconfig/node-lts/tsconfig.json", "include": ["src/**/*"] }'
    );
    const config = createConfig({ dirPath, isRoot: true, doesContainTypeScript: true, packageJson });

    await generatePackageJson(config, config, true);

    const generated = z
      .object({ devDependencies: z.record(z.string(), z.string()) })
      .parse(JSON.parse(await fs.readFile(packageJsonPath, 'utf8')));
    expect(generated.devDependencies['@tsconfig/node-lts']).toBe('26.0.1');
    expect(generated.devDependencies['@tsconfig/node-ts']).toBeUndefined();
  } finally {
    await disposeTypeScriptApi();
    await fs.rm(dirPath, { recursive: true, force: true });
  }
});
