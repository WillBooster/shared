import { expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { generateRenovateJsonc } from '../../src/generators/renovateJsonc.js';
import { createConfig } from '../helpers/testConfig.js';

const sharedPreset = 'github>WillBooster/willbooster-configs:renovate.jsonc';
const basePreset = 'github>WillBooster/willbooster-configs:renovate-base.jsonc';

test('updates the canonical config without rewriting its unrelated content', async () => {
  await withRepository(
    {
      'renovate.jsonc': `{
  // Keep this repository setting.
  "labels": ["dependencies"]
}
`,
    },
    async (dirPath) => {
      await generateRenovateJsonc(createConfig({ dirPath }));

      const content = fs.readFileSync(path.join(dirPath, 'renovate.jsonc'), 'utf8');
      expect(content).toContain('// Keep this repository setting.');
      expect(content).toContain('"labels": ["dependencies"]');
      expect(content).toContain(sharedPreset);
    }
  );
});

test('does not shadow a non-canonical Renovate config', async () => {
  const oldContent = '{ "labels": ["dependencies"] }\n';
  await withRepository({ 'renovate.json': oldContent }, async (dirPath) => {
    await generateRenovateJsonc(createConfig({ dirPath }));

    expect(fs.existsSync(path.join(dirPath, 'renovate.jsonc'))).toBe(false);
    expect(fs.readFileSync(path.join(dirPath, 'renovate.json'), 'utf8')).toBe(oldContent);
  });
});

test('does not shadow a dangling symlink at a non-canonical Renovate location', async () => {
  await withRepository({}, async (dirPath) => {
    fs.symlinkSync('missing-renovate.json', path.join(dirPath, 'renovate.json'));

    await generateRenovateJsonc(createConfig({ dirPath }));

    expect(fs.existsSync(path.join(dirPath, 'renovate.jsonc'))).toBe(false);
    expect(fs.lstatSync(path.join(dirPath, 'renovate.json')).isSymbolicLink()).toBe(true);
  });
});

test('leaves an unparsable canonical config untouched', async () => {
  const oldContent = '{ invalid';
  await withRepository({ 'renovate.jsonc': oldContent }, async (dirPath) => {
    await generateRenovateJsonc(createConfig({ dirPath }));

    expect(fs.readFileSync(path.join(dirPath, 'renovate.jsonc'), 'utf8')).toBe(oldContent);
  });
});

test.each([
  ['without a Renovate config', {}],
  ['extending renovate-base.jsonc', { 'renovate.jsonc': JSON.stringify({ extends: [basePreset] }) }],
])('extends renovate-base.jsonc alone in a repository outside the WillBooster organizations %s', async (_, files) => {
  await withRepository(files, async (dirPath) => {
    await generateRenovateJsonc(
      createConfig({ dirPath, repository: 'github:someone/example', isWillBoosterRepo: false })
    );

    const settings = JSON.parse(fs.readFileSync(path.join(dirPath, 'renovate.jsonc'), 'utf8')) as {
      $schema?: string;
      extends: string[];
    };
    expect(settings).toEqual({ $schema: 'https://docs.renovatebot.com/renovate-schema.json', extends: [basePreset] });
  });
});

test.each([
  ['without a Renovate config', {}, {}],
  ['with a renovate.jsonc', { 'renovate.jsonc': '{ "labels": ["dependencies"] }' }, { labels: ['dependencies'] }],
  ['with a renovate.json', { 'renovate.json': '{ "labels": ["dependencies"] }' }, { labels: ['dependencies'] }],
  ['that opts out', { 'renovate.json': '{ "forkProcessing": "disabled" }' }, { forkProcessing: 'disabled' }],
])('writes the settings of a fork %s to renovate.json', async (_, files, expected) => {
  await withRepository(files, async (dirPath) => {
    await generateRenovateJsonc(createConfig({ dirPath, isFork: true }));

    expect(fs.readdirSync(dirPath)).toEqual(['renovate.json']);
    expect(JSON.parse(fs.readFileSync(path.join(dirPath, 'renovate.json'), 'utf8'))).toEqual({
      $schema: 'https://docs.renovatebot.com/renovate-schema.json',
      description: expect.any(String),
      extends: [sharedPreset],
      forkProcessing: 'enabled',
      ...expected,
    });
  });
});

test.each(['renovate.jsonc', 'renovate.json'])('keeps the comments of a %s of a fork', async (fileName) => {
  const files = { [fileName]: '// header\n{\n  // keep\n  "labels": ["dependencies"],\n}\n' };
  await withRepository(files, async (dirPath) => {
    await generateRenovateJsonc(createConfig({ dirPath, isFork: true }));

    expect(fs.readdirSync(dirPath)).toEqual(['renovate.json']);
    const content = fs.readFileSync(path.join(dirPath, 'renovate.json'), 'utf8');
    expect(content).toContain('// header\n');
    expect(content).toContain('// keep\n  "labels": ["dependencies"]');
    expect(content).toContain('"forkProcessing": "enabled"');
  });
});

test('keeps the formatting of a complete renovate.json of a fork', async () => {
  const content = `{"forkProcessing":"enabled","description":"Why","extends":["${sharedPreset}"],"$schema":"https://docs.renovatebot.com/renovate-schema.json"}`;
  await withRepository({ 'renovate.json': content }, async (dirPath) => {
    await generateRenovateJsonc(createConfig({ dirPath, isFork: true }));
    expect(fs.readFileSync(path.join(dirPath, 'renovate.json'), 'utf8')).toBe(content);
  });
});

test('leaves both Renovate configs of a fork untouched', async () => {
  const files = { 'renovate.json': '{}', 'renovate.jsonc': '{ "labels": ["dependencies"] }' };
  await withRepository(files, async (dirPath) => {
    await generateRenovateJsonc(createConfig({ dirPath, isFork: true }));

    for (const [name, content] of Object.entries(files)) {
      expect(fs.readFileSync(path.join(dirPath, name), 'utf8')).toBe(content);
    }
  });
});

async function withRepository(files: Record<string, string>, run: (dirPath: string) => Promise<void>): Promise<void> {
  const dirPath = await fs.promises.realpath(fs.mkdtempSync(path.join(os.tmpdir(), 'wbfy-renovate-')));
  try {
    for (const [relativePath, content] of Object.entries(files)) {
      const filePath = path.join(dirPath, relativePath);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, content);
    }
    await run(dirPath);
  } finally {
    fs.rmSync(dirPath, { recursive: true, force: true });
  }
}
