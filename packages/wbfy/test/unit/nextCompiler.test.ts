import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';

import { fixNextConfigJson } from '../../src/fixers/nextConfig.js';
import { getPackageConfig } from '../../src/packageConfig.js';

test('moves the compiler setting of a Blitz app to the top level on Next.js 16 and keeps its value', async () => {
  await fs.mkdir('.tmp', { recursive: true });
  const dirPath = await fs.mkdtemp(path.resolve('.tmp/next-compiler-'));
  try {
    const filePath = path.join(dirPath, 'next.config.mjs');
    await fs.writeFile(
      path.join(dirPath, 'package.json'),
      JSON.stringify({ name: 'app', dependencies: { blitz: '3.0.2', next: '16.5.3' } })
    );
    await fs.writeFile(
      filePath,
      "export default { reactCompiler: true, experimental: { optimizeCss: true, reactCompiler: { compilationMode: 'annotation' } } };\n"
    );
    const config = await getPackageConfig(dirPath, { isRoot: false });
    assert.ok(config);
    await fixNextConfigJson(config);
    const first = await fs.readFile(filePath, 'utf8');
    const module = await import(filePath);
    expect(module.default).toMatchObject({ reactCompiler: { compilationMode: 'annotation' } });
    expect(module.default.experimental).toEqual({ optimizeCss: true });
    await fixNextConfigJson(config);
    expect(await fs.readFile(filePath, 'utf8')).toBe(first);
  } finally {
    await fs.rm(dirPath, { recursive: true, force: true });
  }
});

test('reapplying Blitz configuration on Next.js 15 keeps the compiler experimental and preserves other settings', async () => {
  await fs.mkdir('.tmp', { recursive: true });
  const dirPath = await fs.mkdtemp(path.resolve('.tmp/next-compiler-'));
  try {
    const filePath = path.join(dirPath, 'next.config.mjs');
    await fs.writeFile(
      path.join(dirPath, 'package.json'),
      JSON.stringify({ name: 'app', dependencies: { blitz: '3.0.2', next: '15.5.31' } })
    );
    await fs.writeFile(
      filePath,
      "export default { reactCompiler: { compilationMode: 'annotation' }, experimental: { optimizeCss: true } };\n"
    );
    const config = await getPackageConfig(dirPath, { isRoot: false });
    assert.ok(config);
    await fixNextConfigJson(config);
    const first = await fs.readFile(filePath, 'utf8');
    const module = await import(filePath);
    expect(module.default.reactCompiler).toBeUndefined();
    expect(module.default.experimental).toEqual({
      optimizeCss: true,
      reactCompiler: { compilationMode: 'annotation' },
    });
    await fixNextConfigJson(config);
    expect(await fs.readFile(filePath, 'utf8')).toBe(first);
  } finally {
    await fs.rm(dirPath, { recursive: true, force: true });
  }
});
