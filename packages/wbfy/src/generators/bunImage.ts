import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';

import {
  type Arg,
  type Copy,
  DockerfileParser,
  type From,
  type Instruction,
  type Onbuild,
  type Run,
} from 'dockerfile-ast';
import fg from 'fast-glob';
import semver from 'semver';
import { z } from 'zod';

import releaseAgeGate from '../../configs/releaseAgeGate.json' with { type: 'json' };
import { fsUtil } from '../utils/fsUtil.js';
import { spawnOrUndefined } from '../utils/spawnUtil.js';

type Range = ReturnType<Instruction['getRange']>;

interface ImageReference {
  isLiteral: boolean;
  range: Range;
  text: string;
}

type Nullable<T> = { [K in keyof T]: T[K] | null | undefined };

const bunImagePattern =
  /^(?<name>(?:(?:index\.)?docker\.io\/)?oven\/bun):(?<version>\d+\.\d+\.\d+)(?<variant>-[\w.-]+)?(?:@sha256:[\da-f]{64})?$/u;
// Everything else that may name the official image is refused instead of interpreted: quotes and variables follow rules
// of Docker that are error-prone to imitate. Only a literal other registry is certain to be another image.
const otherRegistryPattern = /^(?!(?:index\.)?docker\.io\/)[\w.:/-]+\/oven\/bun/u;

const dockerHubTagSchema = z.object({
  digest: z.string().regex(/^sha256:[\da-f]{64}$/u),
  tag_last_pushed: z.iso.datetime(),
});

/**
 * Returns the new contents of the Dockerfiles whose official Bun image is older than `bunVersion`.
 * An image runs `wb` with its own Bun, so one left behind by `mise.toml` stops at startup when `wb`
 * needs the newer Bun, which no check of the repository itself notices.
 * Throws when an image cannot follow, so that the caller changes neither place.
 */
export async function planBunImageUpdates(dirPath: string, bunVersion: string): Promise<Map<string, string>> {
  const newContents = new Map<string, string>();
  const digests = new Map<string, Promise<string>>();
  for (const filePath of await listDockerfilePaths(dirPath)) {
    const content = await fsUtil.readFileConfinedIfExists(filePath);
    if (!content) continue;
    const newContent = await updateBunImages(content, filePath, bunVersion, async (tag) => {
      const digest = digests.get(tag) ?? fetchBunImageDigest(tag);
      digests.set(tag, digest);
      return await digest;
    });
    // Writes through a symbolic link are refused, so change the file that it names.
    if (newContent !== content) newContents.set(await fs.promises.realpath(filePath), newContent);
  }
  return newContents;
}

async function listDockerfilePaths(dirPath: string): Promise<string[]> {
  // The directories that Renovate's config:recommended ignores hold samples, not images of the repository.
  const ignored = [
    'node_modules',
    'bower_components',
    'vendor',
    'examples',
    '__tests__',
    'test',
    'tests',
    '__fixtures__',
  ];
  const result = await spawnOrUndefined(
    'git',
    [
      'ls-files',
      '-z',
      '--cached',
      '--others',
      '--exclude-standard',
      '--',
      ':(glob,icase)**/*dockerfile*',
      ':(glob,icase)**/*containerfile*',
      ...ignored.map((name) => `:(exclude,glob)**/${name}/**`),
    ],
    { cwd: dirPath }
  );
  const filePaths =
    result?.status === 0
      ? result.stdout.split('\0')
      : // A project that has a manifest is supported before `git init` too.
        await fg.glob('**/*{docker,container}file*', {
          cwd: dirPath,
          dot: true,
          caseSensitiveMatch: false,
          ignore: ignored.map((name) => `**/${name}/**`),
        });
  return filePaths
    .filter((filePath) =>
      /^(?:.+\.)?(?:docker|container)file(?:\..+)?(?<!\.dockerignore)$/iu.test(path.basename(filePath))
    )
    .map((filePath) => path.resolve(dirPath, filePath));
}

async function updateBunImages(
  content: string,
  filePath: string,
  bunVersion: string,
  resolveDigest: (tag: string) => Promise<string>
): Promise<string> {
  const lineOffsets = [0, ...[...content.matchAll(/\r\n|\r|\n/gu)].map((match) => match.index + match[0].length)];
  const toOffset = ({ line, character }: Range['start']): number => (lineOffsets[line] ?? content.length) + character;
  let newContent = content;
  // From the last one, so that the ranges of the remaining ones stay valid.
  for (const { isLiteral, range, text } of listImageReferences(content).toReversed()) {
    if (!/oven\/bun(?![\w./-])/u.test(text) || otherRegistryPattern.test(text)) continue;
    const { name, version, variant = '' } = bunImagePattern.exec(text)?.groups ?? {};
    if (version && semver.gte(version, bunVersion)) continue;
    if (!version || !isLiteral) {
      throw new Error(
        `${filePath}:${range.start.line + 1} uses ${text}, which wbfy cannot raise to the Bun ${bunVersion} of mise.toml. Write the image literally where it is used, with an exact version such as oven/bun:${bunVersion}-slim, or copy the Bun that mise installs.`
      );
    }
    const tag = `${bunVersion}${variant}`;
    newContent = `${newContent.slice(0, toOffset(range.start))}${name}:${tag}@${await resolveDigest(tag)}${newContent.slice(toOffset(range.end))}`;
  }
  return newContent;
}

function listImageReferences(content: string): ImageReference[] {
  const instructions = DockerfileParser.parse(content).getInstructions();
  const firstFromIndex = instructions.findIndex((instruction) => instruction.getKeyword() === 'FROM');
  return instructions
    .map((instruction) =>
      instruction.getKeyword() === 'ONBUILD'
        ? ((instruction as Onbuild).getTriggerInstruction() ?? instruction)
        : instruction
    )
    .flatMap((instruction, index): Nullable<ImageReference>[] => {
      switch (instruction.getKeyword()) {
        case 'FROM': {
          const from = instruction as From;
          return [{ isLiteral: true, range: from.getImageRange(), text: from.getImage() }];
        }
        case 'COPY': {
          // getFromFlag() finds the flag only when it is the only one.
          return (instruction as Copy)
            .getFlags()
            .filter((flag) => flag.getName() === 'from')
            .map((flag) => ({ range: flag.getValueRange(), ...unquote(flag.getValue()) }));
        }
        case 'RUN': {
          return (instruction as Run)
            .getFlags()
            .filter((flag) => flag.getName() === 'mount')
            .map((flag) => {
              const { isLiteral, text } = unquote(flag.getValue());
              if (isLiteral) {
                const option = flag.getOptions().find((candidate) => isFromOption(candidate.getName()));
                return { isLiteral, range: option?.getValueRange(), text: option?.getValue() };
              }
              // The parser does not split a quoted option list.
              const option = text?.split(',').find((candidate) => isFromOption(candidate.split('=')[0]));
              return { isLiteral, range: flag.getValueRange(), text: option?.slice('from='.length) };
            });
        }
        case 'ARG': {
          // FROM sees only the ARGs above the first one. It can append a variant to their value, which must not follow a
          // digest, so the value cannot be raised in place.
          if (index > firstFromIndex) return [];
          return (instruction as Arg).getProperties().map((property) => ({
            isLiteral: false,
            range: property.getValueRange(),
            text: property.getValue(),
          }));
        }
        default: {
          return [];
        }
      }
    })
    .filter((reference): reference is ImageReference => !!reference.range && typeof reference.text === 'string');
}

function isFromOption(name: string | undefined): boolean {
  // BuildKit ignores the case of the option names.
  return name?.toLowerCase() === 'from';
}

function unquote(value: string | null): { isLiteral: boolean; text: string | undefined } {
  const text = value?.replaceAll(/["']/gu, '');
  return { isLiteral: !value || text === value, text };
}

async function fetchBunImageDigest(tag: string): Promise<string> {
  const response = await fetch(`https://hub.docker.com/v2/repositories/oven/bun/tags/${tag}`, {
    signal: AbortSignal.timeout(30_000),
  });
  assert.ok(response.ok, `Docker Hub answered ${response.status} for oven/bun:${tag}, so the image cannot be updated.`);
  const { digest, tag_last_pushed: pushedAt } = dockerHubTagSchema.parse(await response.json());
  const availableAt = new Date(Date.parse(pushedAt) + releaseAgeGate.days * 86_400_000);
  if (availableAt.getTime() > Date.now()) {
    throw new Error(
      `oven/bun:${tag} was pushed at ${pushedAt}, less than ${releaseAgeGate.days} days ago. Re-run wbfy after ${availableAt.toISOString()}.`
    );
  }
  return digest;
}
