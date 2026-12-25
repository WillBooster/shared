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
  argName?: string;
  range: Range;
  text: string;
}

// A variable without a default value can hold any registry, so it counts as the official one.
const bunImagePattern = /^(?<name>(?:(?:index\.)?docker\.io\/|.*\$.*[/}])?oven\/bun)(?::(?<tag>[^@]*))?(?:@.*)?$/u;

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
  for (const { range, text, image: resolvedImage } of resolveImageReferences(
    listImageReferences(content)
  ).toReversed()) {
    // A reference that is nothing but a variable takes its image from the ARG, which is listed on its own.
    if (/^\$(?:\w+|\{\w+\})$/u.test(text)) continue;
    const image = bunImagePattern.exec(resolvedImage)?.groups;
    if (!image) continue;
    const { version, variant = '' } =
      /^(?<version>\d+\.\d+\.\d+)(?<variant>-[\w.-]+)?$/u.exec(image.tag ?? '')?.groups ?? {};
    if (!version || text.includes('$')) {
      throw new Error(
        `${filePath}:${range.start.line + 1} uses ${text}, which wbfy cannot keep at the Bun ${bunVersion} of mise.toml. Write the image with an exact version, such as oven/bun:${bunVersion}-slim, or copy the Bun that mise installs.`
      );
    }
    if (semver.gte(version, bunVersion)) continue;
    const tag = `${bunVersion}${variant}`;
    newContent = `${newContent.slice(0, toOffset(range.start))}${image.name}:${tag}@${await resolveDigest(tag)}${newContent.slice(toOffset(range.end))}`;
  }
  return newContent;
}

/** Fills in the default values as Docker does for FROM, which sees only the ARGs above the first FROM. */
function resolveImageReferences(references: ImageReference[]): (ImageReference & { image: string })[] {
  const globalArgs = new Map<string, string>();
  let isGlobalScope = true;
  return references.flatMap((reference) => {
    isGlobalScope &&= reference.argName !== undefined;
    if (!isGlobalScope && reference.argName !== undefined) return [];
    const image = expandVariables(reference.text, globalArgs);
    if (reference.argName !== undefined) globalArgs.set(reference.argName, image);
    return [{ ...reference, image }];
  });
}

function expandVariables(text: string, values: ReadonlyMap<string, string>): string {
  return text.replaceAll(
    /\$(?:(?<name>\w+)|\{(?<bracedName>\w+)(?:(?<operator>:?-)(?<fallback>[^{}]*))?\})/gu,
    (variable: string, name?: string, bracedName?: string, operator?: string, fallback?: string) => {
      const value = values.get(name ?? bracedName ?? '');
      return (operator === ':-' ? value || fallback : (value ?? fallback)) ?? variable;
    }
  );
}

function listImageReferences(content: string): ImageReference[] {
  return DockerfileParser.parse(content)
    .getInstructions()
    .map((instruction) =>
      instruction.getKeyword() === 'ONBUILD'
        ? ((instruction as Onbuild).getTriggerInstruction() ?? instruction)
        : instruction
    )
    .flatMap((instruction) => {
      switch (instruction.getKeyword()) {
        case 'FROM': {
          const from = instruction as From;
          return [{ range: from.getImageRange(), text: from.getImage() }];
        }
        case 'COPY': {
          // getFromFlag() finds the flag only when it is the only one.
          return (instruction as Copy)
            .getFlags()
            .filter((flag) => flag.getName() === 'from')
            .map((flag) => ({ range: flag.getValueRange(), text: flag.getValue() }));
        }
        case 'RUN': {
          return (instruction as Run).getFlags().map((flag) => {
            // BuildKit ignores the case of the option names.
            const option =
              flag.getName() === 'mount'
                ? flag.getOptions().find((candidate) => candidate.getName().toLowerCase() === 'from')
                : undefined;
            return { range: option?.getValueRange(), text: option?.getValue() };
          });
        }
        case 'ARG': {
          // A FROM can take the whole image reference from the default value.
          return (instruction as Arg).getProperties().map((property) => ({
            argName: property.getName(),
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
