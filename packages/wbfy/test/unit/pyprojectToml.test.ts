import { afterEach, expect, spyOn, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { generatePyprojectToml } from '../../src/generators/pyprojectToml.js';
import { fsUtil } from '../../src/utils/fsUtil.js';
import { createConfig } from '../helpers/testConfig.js';

afterEach(() => {
  fsUtil.setRootDirPath(undefined);
});

test('disables builds in each pyproject.toml that uv manages, keeping the rest of the file', async () => {
  const project = `[project] # the app\nname = "app"\n`;
  const { files, warnings } = await generate({
    'pyproject.toml': `${project}\n[tool.uv]\npackage = false # an app\nno-binary-package = ["x"]\n\n[tool.black]\nline-length = 120\n`,
    'locked/pyproject.toml': project,
    'locked/uv.lock': 'version = 1\n',
    'sources/pyproject.toml': `${project}\n[tool.uv.sources]\na = { workspace = true }\n`,
    'poetry/pyproject.toml': `[tool.poetry]\nname = "app"\n`,
  });

  expect(files).toEqual({
    'pyproject.toml': `${project}\n[tool.uv]\npackage = false # an app\nno-binary-package = ["x"]\nno-build = true\n\n[tool.black]\nline-length = 120\n`,
    'locked/pyproject.toml': `${project}\n[tool.uv]\nno-build = true\n`,
    'locked/uv.lock': 'version = 1\n',
    'sources/pyproject.toml': `${project}\n[tool.uv.sources]\na = { workspace = true }\n\n[tool.uv]\nno-build = true\n`,
    'poetry/pyproject.toml': `[tool.poetry]\nname = "app"\n`,
  });
  expect(warnings).toEqual([]);
});

test('keeps an existing no-build and warns about false', async () => {
  const input = {
    'allowed/pyproject.toml': `[tool.uv]\nno-build = false # needs a build\n`,
    'pyproject.toml': `[tool.uv]\nno-build = true # no builds\n`,
  };
  const { files, warnings } = await generate(input);

  expect(files).toEqual(input);
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain('allowed/pyproject.toml');
});

async function generate(input: Record<string, string>): Promise<{ files: Record<string, string>; warnings: string[] }> {
  // The generator skips gitignored paths, which include this repository's `.tmp`.
  const dirPath = fs.mkdtempSync(path.join(os.tmpdir(), 'wbfy-pyproject-'));
  const warnings: string[] = [];
  const warnMock = spyOn(console, 'warn').mockImplementation((message: string) => {
    warnings.push(message);
  });
  try {
    for (const [name, content] of Object.entries(input)) {
      const filePath = path.join(dirPath, name);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, content);
    }
    fsUtil.setRootDirPath(dirPath);
    await generatePyprojectToml(createConfig({ dirPath, isRoot: true }));
    const files = Object.fromEntries(
      Object.keys(input).map((name) => [name, fs.readFileSync(path.join(dirPath, name), 'utf8')])
    );
    return { files, warnings };
  } finally {
    warnMock.mockRestore();
    fs.rmSync(dirPath, { force: true, recursive: true });
  }
}
