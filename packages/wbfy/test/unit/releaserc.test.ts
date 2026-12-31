import { expect, test } from 'bun:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { generateReleaserc } from '../../src/generators/releaserc.js';
import { fsUtil } from '../../src/utils/fsUtil.js';
import { createConfig } from '../helpers/testConfig.js';

test('publishes with wb instead of @semantic-release/npm, keeping its options', async () => {
  const dirPath = await fs.mkdtemp(path.join(os.tmpdir(), 'wbfy-release-'));
  try {
    fsUtil.setRootDirPath(dirPath);
    const file = path.join(dirPath, '.releaserc.json');
    await fs.writeFile(file, JSON.stringify({ plugins: [['@semantic-release/npm', { pkgRoot: 'dist' }]] }));
    await generateReleaserc(createConfig({ dirPath, isRoot: true }));
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({
      plugins: [['@willbooster/wb', { pkgRoot: 'dist' }]],
    });
  } finally {
    fsUtil.setRootDirPath(undefined);
    await fs.rm(dirPath, { recursive: true, force: true });
  }
});

test('regeneration preserves repository release rules and adds missing defaults only once', async () => {
  const dirPath = await fs.mkdtemp(path.join(os.tmpdir(), 'wbfy-release-'));
  try {
    fsUtil.setRootDirPath(dirPath);
    const config = createConfig({ dirPath, isRoot: true });
    const file = path.join(dirPath, '.releaserc.json');
    const releaseRules = [
      { release: 'major', breaking: true },
      { type: 'docs', release: 'patch' },
    ];
    const analyzer = '@semantic-release/commit-analyzer';
    await fs.writeFile(file, JSON.stringify({ plugins: [[analyzer, { releaseRules }]] }));
    await generateReleaserc(config);
    await generateReleaserc(config);
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toMatchObject({
      plugins: [[analyzer, { releaseRules: [...releaseRules, { type: 'revert', release: 'patch' }] }]],
    });
  } finally {
    fsUtil.setRootDirPath(undefined);
    await fs.rm(dirPath, { recursive: true, force: true });
  }
});
