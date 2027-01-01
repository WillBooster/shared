import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { generateLefthook } from '../../src/generators/lefthook.js';
import { removeOxfmtConfig } from '../../src/generators/oxfmtConfig.js';
import { generateRenovateJsonc } from '../../src/generators/renovateJsonc.js';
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
  ['a file of a package with bundled dependencies', 'a.js', { bundleDependencies: true, files: ['a.js'] }],
  ['a main entry without its extension', 'index.js', { main: './index' }],
  ['a nested export', 'lib/a.js', { exports: { '.': { node: { import: ['./lib/a.js'] } } } }],
  ['an export pattern across directories', 'lib/pre-x/y/a.js', { exports: { './*': './lib/pre-*.js' } }],
  ['a command', 'cli.js', { bin: { cli: 'cli.js' } }],
  ['a command in a directory of commands', 'cli/a.sh', { directories: { bin: './cli' }, files: ['dist'] }],
  ['a directory of commands without files', 'cli/a.sh', { directories: { bin: 'cli' } }],
  ['an import alias', 'CLAUDE.md', { imports: { '#rules': { default: './CLAUDE.md' } } }],
  ['a command outside the listed files', 'cli.js', { bin: './cli.js', files: ['dist'] }],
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
  ['no entry point names, without files', { main: 'index.js' }],
  ['only an export names, but npm does not pack', { exports: { './*': './*' }, files: ['dist'] }],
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
  for (const rootDirPath of [dirPath, path.join(dirPath, 'packages/inner')]) {
    fsUtil.setRootDirPath(rootDirPath);
    expect(await fsUtil.removeConfined(path.join(dirPath, 'packages/inner/hooks'), { recursive: true })).toBe(false);
  }
});

test.each(['.lefthook', '.lefthook/tools'])(
  'keeps the hook directory with a public package in %s',
  async (packagePath) => {
    write('package.json', JSON.stringify({ name: 'root', private: true, workspaces: [packagePath] }));
    write(`${packagePath}/package.json`, JSON.stringify({ name: 'public-hooks', files: ['hook.sh'] }));
    write(`${packagePath}/hook.sh`);
    await generateLefthook(createConfig({ dirPath, isRoot: true }));
    expect(fs.existsSync(path.join(dirPath, packagePath, 'hook.sh'))).toBe(true);
    expect(fs.existsSync(path.join(dirPath, packagePath, 'package.json'))).toBe(true);
    expect(fs.existsSync(path.join(dirPath, '.lefthook/post-merge/prepare.sh'))).toBe(true);
  }
);

test('keeps a shipped file that is reached through a linked directory', async () => {
  write('package.json', JSON.stringify({ files: ['rules'], name: 'public-package' }));
  write('rules/general.mdc');
  fs.mkdirSync(path.join(dirPath, '.cursor'));
  fs.symlinkSync('../rules', path.join(dirPath, '.cursor/rules'));
  expect(await fsUtil.removeConfined(path.join(dirPath, '.cursor/rules/general.mdc'))).toBe(false);
});

test.each([{ files: ['./'] }, { exports: { './*': './*' } }])(
  'removes a link and .npmrc despite %j',
  async (manifest) => {
    write('package.json', JSON.stringify({ name: 'public-package', ...manifest }));
    write('AGENTS.md');
    write('.npmrc');
    fs.symlinkSync('AGENTS.md', path.join(dirPath, 'CLAUDE.md'));
    expect(await fsUtil.removeConfined(path.join(dirPath, 'CLAUDE.md'))).toBe(true);
    expect(await fsUtil.removeConfined(path.join(dirPath, '.npmrc'))).toBe(true);
  }
);

test('keeps a shipped file that wbfy names in another case', async () => {
  write('package.json', JSON.stringify({ files: ['claude.md'], name: 'public-package' }));
  write('claude.md');
  // On a case-sensitive file system, CLAUDE.md is another file, which does not exist.
  await fsUtil.removeConfined(path.join(dirPath, 'CLAUDE.md'));
  expect(fs.existsSync(path.join(dirPath, 'claude.md'))).toBe(true);
});

test('does not rename the Renovate config that a fork ships', async () => {
  write('package.json', JSON.stringify({ files: ['renovate.jsonc'], name: 'public-package' }));
  write('renovate.jsonc', '{}');
  await generateRenovateJsonc(createConfig({ dirPath, isFork: true }));
  expect(fs.existsSync(path.join(dirPath, 'renovate.jsonc'))).toBe(true);
});

test('replaces links in a hook directory that stays', async () => {
  write('package.json', JSON.stringify({ files: ['.lefthook/own.sh'], name: 'public-package' }));
  write('.lefthook/own.sh');
  write('shared/prepare.sh', 'original');
  fs.symlinkSync('../shared', path.join(dirPath, '.lefthook/post-merge'));
  fs.symlinkSync('../shared/prepare.sh', path.join(dirPath, '.lefthook/normalize-bun-lockfile.sh'));
  await generateLefthook(createConfig({ dirPath, isRoot: true }));
  expect(fs.readFileSync(path.join(dirPath, 'shared/prepare.sh'), 'utf8')).toBe('original');
  expect(fs.existsSync(path.join(dirPath, '.lefthook/own.sh'))).toBe(true);
  for (const file of ['normalize-bun-lockfile.sh', 'post-merge/prepare.sh']) {
    expect(fs.lstatSync(path.join(dirPath, '.lefthook', file)).mode & 0o111).not.toBe(0);
    expect(fs.realpathSync(path.join(dirPath, '.lefthook', file))).toBe(path.join(dirPath, '.lefthook', file));
  }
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
