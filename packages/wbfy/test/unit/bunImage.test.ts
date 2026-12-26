import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { spawnAsync } from '@willbooster/shared-lib-node/src';

import { planBunImageUpdates } from '../../src/generators/bunImage.js';
import { generateMiseToml, minimumBunVersion } from '../../src/generators/miseToml.js';
import { fsUtil } from '../../src/utils/fsUtil.js';
import { createConfig } from '../helpers/testConfig.js';

const oldDigest = `sha256:${'0'.repeat(64)}`;
// The digests that Docker Hub serves for these released, immutable versions.
const slimImage = 'oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643';

let dirPath: string;

beforeEach(async () => {
  fs.mkdirSync('.tmp', { recursive: true });
  dirPath = fs.mkdtempSync(path.resolve('.tmp', 'wbfy-bun-image-'));
  await spawnAsync('git', ['init', '--quiet'], { cwd: dirPath });
  fsUtil.setRootDirPath(dirPath);
});

afterEach(() => {
  // Process-wide state, which would confine a later test to the deleted directory.
  fsUtil.setRootDirPath(undefined);
  fs.rmSync(dirPath, { force: true, recursive: true });
});

function writeFile(filePath: string, content: string): string {
  const absolutePath = path.join(dirPath, filePath);
  fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
  fs.writeFileSync(absolutePath, content);
  return absolutePath;
}

test('raises every older official Bun image and keeps the rest of the Dockerfile', async () => {
  const dockerfilePath = writeFile('Dockerfile', buildDockerfile(`oven/bun:1.4.3-slim@${oldDigest}`));
  const nestedPath = writeFile('container/Dockerfile.worker.prod', 'FROM oven/bun:1.4.3-slim\n');
  writeFile('test/fixtures/Dockerfile', 'FROM oven/bun:1.4.3-slim\n');
  writeFile('.gitignore', 'Dockerfile.generated\n');
  writeFile('Dockerfile.generated', 'FROM oven/bun:1.4.3-slim\n');

  expect(await planBunImageUpdates(dirPath, '1.4.5')).toEqual(
    new Map([
      [dockerfilePath, buildDockerfile(slimImage)],
      [nestedPath, `FROM ${slimImage}\n`],
    ])
  );
}, 60_000);

test('finds the Dockerfiles of a project without Git', async () => {
  // Outside this repository, whose Git would answer for a directory inside it.
  const projectDirPath = fs.mkdtempSync(path.join(os.tmpdir(), 'wbfy-bun-image-'));
  try {
    fsUtil.setRootDirPath(projectDirPath);
    const dockerfilePath = path.join(fs.realpathSync(projectDirPath), 'Dockerfile');
    fs.writeFileSync(dockerfilePath, 'FROM oven/bun:1.4.3-slim\n');
    expect(await planBunImageUpdates(projectDirPath, '1.4.5')).toEqual(
      new Map([[dockerfilePath, `FROM ${slimImage}\n`]])
    );
  } finally {
    fs.rmSync(projectDirPath, { force: true, recursive: true });
  }
}, 60_000);

test('updates the file that a linked Dockerfile names', async () => {
  const sharedPath = writeFile('docker/shared', 'FROM oven/bun:1.4.3-slim\n');
  fs.symlinkSync('docker/shared', path.join(dirPath, 'Dockerfile'));
  expect(await planBunImageUpdates(dirPath, '1.4.5')).toEqual(new Map([[sharedPath, `FROM ${slimImage}\n`]]));
}, 60_000);

test.each([
  'oven/bun',
  'oven/bun:slim',
  `oven/bun@${oldDigest}`,
  'oven/bun:1.4',
  'oven/bun:${BUN_VERSION}-slim',
  '${REGISTRY}/oven/bun:1.4.3',
  '${REGISTRY:-docker.io}/oven/bun:1.4.3',
  '${REGISTRY_WITH_SLASH}oven/bun:1.4.3',
  '${IMAGE:-oven/bun}',
])('refuses %s, which is not a plain image with an exact version', async (image) => {
  writeFile('Dockerfile', `FROM debian\nCOPY --from=${image} /usr/local/bin/bun /usr/local/bin/\n`);
  await expect(planBunImageUpdates(dirPath, '1.4.5')).rejects.toThrow(`Dockerfile:2 uses ${image}`);
});

test.each([
  'COPY --from="oven/bun:1.4.3" /bun /bun',
  'RUN --mount=from="oven/bun:1.4.3",target=/bun true',
  'RUN --mount="from=oven/bun:1.4.3,target=/bun" true',
  'RUN --mount=target=/bun,"from=oven/bun:1.4.3" true',
  'RUN --mount=target="/my bun",from=oven/bun:1.4.3 true',
  'RUN --mount=type=bind,\\\nfrom=oven/bun:1.4.3,target=/bun true',
])('refuses the quoted or wrapped option of %s', async (instruction) => {
  writeFile('Dockerfile', `FROM debian\n${instruction}\n`);
  await expect(planBunImageUpdates(dirPath, '1.4.5')).rejects.toThrow(/Dockerfile:[23] uses .*oven\/bun:1\.4\.3/u);
});

test('raises an image beside a quoted option of another mount', async () => {
  const instruction = 'RUN --mount=type=cache,target="/cache" --mount=type=bind,target=/bun,from=';
  writeFile('Dockerfile', `FROM debian\n${instruction}oven/bun:1.4.3 true\n`);
  const updates = await planBunImageUpdates(dirPath, '1.4.5');
  const [content] = updates.values();
  expect(content).toMatch(
    /type=cache,target="\/cache" --mount=type=bind,target=\/bun,from=oven\/bun:1\.4\.5@sha256:[\da-f]{64} true/u
  );
});

test('refuses an older image in an ARG, to which a FROM can append a variant', async () => {
  writeFile('Dockerfile', 'ARG BASE=oven/bun:1.4.3\nFROM ${BASE}-slim\n');
  await expect(planBunImageUpdates(dirPath, '1.4.5')).rejects.toThrow('Dockerfile:1 uses oven/bun:1.4.3');
});

test('changes neither mise.toml nor the Dockerfile when no image exists for the pinned Bun', async () => {
  const miseToml = '[tools]\nbun = "99.0.0"\n';
  const dockerfile = 'FROM oven/bun:1.4.3-slim\n';
  const miseTomlPath = writeFile('mise.toml', miseToml);
  const dockerfilePath = writeFile('Dockerfile', dockerfile);

  const info = spyOn(console, 'info');
  try {
    expect(await generateMiseToml(createConfig({ dirPath }))).toBe(false);
    expect(info.mock.calls.flat().join('\n')).toContain('Docker Hub answered 404 for oven/bun:99.0.0-slim');
  } finally {
    info.mockRestore();
  }

  expect(fs.readFileSync(miseTomlPath, 'utf8')).toBe(miseToml);
  expect(fs.readFileSync(dockerfilePath, 'utf8')).toBe(dockerfile);
}, 60_000);

test('refuses an image that Docker Hub got less than 7 days ago', async () => {
  const contents = { 'mise.toml': '[tools]\nbun = "99.0.0"\n', Dockerfile: 'FROM oven/bun:1.4.3-slim\n' };
  for (const [filePath, content] of Object.entries(contents)) writeFile(filePath, content);
  const pushedAt = '2026-01-01T00:00:00.000Z';
  const digest = `sha256:${'a'.repeat(64)}`;
  const fetchMock = spyOn(globalThis, 'fetch').mockImplementation((async () =>
    Response.json({ digest, tag_last_pushed: pushedAt })) as unknown as typeof fetch);
  const info = spyOn(console, 'info');
  try {
    setSystemTime(new Date('2026-01-07T23:59:59.999Z'));
    expect(await generateMiseToml(createConfig({ dirPath }))).toBe(false);
    expect(info.mock.calls.flat().join('\n')).toContain('Re-run wbfy after 2026-01-08T00:00:00.000Z');
    for (const [filePath, content] of Object.entries(contents)) {
      expect(fs.readFileSync(path.join(dirPath, filePath), 'utf8')).toBe(content);
    }

    setSystemTime(new Date('2026-01-08T00:00:00.000Z'));
    expect(await generateMiseToml(createConfig({ dirPath }))).toBe(true);
    expect(fs.readFileSync(path.join(dirPath, 'Dockerfile'), 'utf8')).toBe(`FROM oven/bun:99.0.0-slim@${digest}\n`);
  } finally {
    setSystemTime();
    info.mockRestore();
    fetchMock.mockRestore();
  }
}, 60_000);

test('raises neither wb nor Bun when an image cannot follow', async () => {
  const contents = {
    'mise.toml': `[tools]\nbun = "${minimumBunVersion}"\n`,
    Dockerfile: 'FROM oven/bun:slim\n',
    'package.json': '{ "name": "example", "private": true, "devDependencies": { "@willbooster/wb": "24.5.0" } }\n',
  };
  for (const [filePath, content] of Object.entries(contents)) writeFile(filePath, content);
  // wbfy writes the release-age policy to the package managers' global configs.
  const homeDirPath = path.join(dirPath, '.git/home');
  const { status, stdout, stderr } = await spawnAsync(process.execPath, [path.resolve('src/index.ts'), dirPath], {
    cwd: dirPath,
    env: { ...process.env, CARGO_HOME: path.join(homeDirPath, '.cargo'), HOME: homeDirPath, XDG_CONFIG_HOME: '' },
  });

  expect(status).toBe(1);
  expect(stdout + stderr).toContain('Dockerfile:1 uses oven/bun:slim');
  for (const [filePath, content] of Object.entries(contents)) {
    expect(fs.readFileSync(path.join(dirPath, filePath), 'utf8')).toBe(content);
  }
}, 120_000);

function buildDockerfile(image: string): string {
  return `# FROM oven/bun:1.4.3
ARG PORT=8080 RUNTIME=oven/bun:99.0.0-slim URL=https://hub.docker.com/r/oven/bun
FROM --platform=linux/amd64 ${image} AS bun
RUN <<EOF
FROM oven/bun:1.4.3
EOF
ARG DESCRIPTION="Derived from oven/bun:1.4.3"
RUN --mount=type=cache,target="/cache" true
RUN --mount=type=cache,target=/oven/bun true
RUN --mount=type=bind,from=ghcr.io/oven/bun:1.4.3,target=/bun true
RUN --mount=type=bind,from=${image},target=/bun \\
    true
ONBUILD RUN --mount=type=bind,FROM=${image},target=/bun true
FROM ghcr.io/oven/bun:1.4.3
COPY --from=${image} /usr/local/bin/bun /usr/local/bin/
COPY --link --chown=1000:1000 --from=${image} /usr/local/bin/bun /usr/local/bin/
COPY --from=bun /a /b\r
FROM docker.io/${image}
FROM oven/bun:99.0.0-slim
`;
}
