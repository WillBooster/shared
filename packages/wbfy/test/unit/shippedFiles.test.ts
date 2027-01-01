import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { removeOxfmtConfig } from '../../src/generators/oxfmtConfig.js';
import { fsUtil } from '../../src/utils/fsUtil.js';
import { createConfig } from '../helpers/testConfig.js';

let dirPath: string;

beforeEach(() => {
  dirPath = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wbfy-shipped-')));
  fsUtil.setRootDirPath(dirPath);
});

afterEach(() => {
  fsUtil.setRootDirPath(undefined);
  fs.rmSync(dirPath, { force: true, recursive: true });
});

test.each<[string, string, Record<string, unknown>]>([
  ['a listed file', 'biome.jsonc', { files: ['biome.jsonc'] }],
  ['a file in a listed directory', 'config/a.json', { files: ['config/'] }],
  ['a file matching a pattern', 'babel.config.cjs', { files: ['babel.*.cjs'] }],
  ['a listed file that a pattern excludes', 'a.js', { files: ['a.js', '!*.js'] }],
  ['a file of a package that lists everything', 'CLAUDE.md', { files: ['./'] }],
  ['a file matching in another case', 'CLAUDE.md', { files: ['*.MD'] }],
  ['a main entry without its extension', 'index.js', { main: './index' }],
  ['a nested export', 'lib/a.js', { exports: { '.': { node: { import: ['./lib/a.js'] } } } }],
  ['an export pattern across directories', 'lib/x/foo-a.js', { exports: { './*': './lib/*.js' } }],
  ['a command', 'cli.js', { bin: { cli: 'cli.js' } }],
])('keeps %s of a public package', async (_, file, manifest) => {
  const warn = spyOn(console, 'warn').mockImplementation(() => {});
  try {
    write('package.json', JSON.stringify({ name: 'public-package', ...manifest }));
    write(file);
    expect(await fsUtil.removeConfined(path.join(dirPath, file))).toBe(false);
    expect(fs.existsSync(path.join(dirPath, file))).toBe(true);
    expect(warn.mock.calls.flat().join('\n')).toContain('public-package ships it');
  } finally {
    warn.mockRestore();
  }
});

test.each<[string, Record<string, unknown>]>([
  ['a private package ships', { files: ['a.js'], private: true }],
  ['no field names', { files: ['dist'], main: 'dist/index.js' }],
  ['a later pattern excludes', { files: ['*.js', '!a.js'] }],
])('removes a file that %s', async (_, manifest) => {
  write('package.json', JSON.stringify({ name: 'some-package', ...manifest }));
  write('a.js');
  expect(await fsUtil.removeConfined(path.join(dirPath, 'a.js'))).toBe(true);
  expect(fs.existsSync(path.join(dirPath, 'a.js'))).toBe(false);
});

test('keeps a directory with a shipped file, also when an outer package ships it', async () => {
  write('package.json', JSON.stringify({ files: ['packages/inner/hooks/a.sh'], name: 'outer' }));
  write('packages/inner/package.json', JSON.stringify({ name: 'inner', private: true }));
  write('packages/inner/hooks/a.sh');
  expect(await fsUtil.removeConfined(path.join(dirPath, 'packages/inner/hooks'), { recursive: true })).toBe(false);
});

test('removes a symbolic link and .npmrc, which npm never packs', async () => {
  write('package.json', JSON.stringify({ files: ['./'], name: 'public-package' }));
  write('AGENTS.md');
  write('.npmrc');
  fs.symlinkSync('AGENTS.md', path.join(dirPath, 'CLAUDE.md'));
  expect(await fsUtil.removeConfined(path.join(dirPath, 'CLAUDE.md'))).toBe(true);
  expect(await fsUtil.removeConfined(path.join(dirPath, '.npmrc'))).toBe(true);
});

test('removeOxfmtConfig keeps only the config that a package ships', async () => {
  write('package.json', JSON.stringify({ files: ['oxfmt.config.ts'], name: '@willbooster/oxfmt-config' }));
  write('oxfmt.config.ts');
  write('packages/a/package.json', JSON.stringify({ files: ['dist'], name: 'a' }));
  write('packages/a/oxfmt.config.ts');
  await removeOxfmtConfig(createConfig({ dirPath }));
  await removeOxfmtConfig(createConfig({ dirPath: path.join(dirPath, 'packages/a') }));
  expect(fs.existsSync(path.join(dirPath, 'oxfmt.config.ts'))).toBe(true);
  expect(fs.existsSync(path.join(dirPath, 'packages/a/oxfmt.config.ts'))).toBe(false);
});

function write(file: string, content = 'x'): void {
  const filePath = path.join(dirPath, file);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}
