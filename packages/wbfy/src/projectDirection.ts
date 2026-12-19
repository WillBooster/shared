import path from 'node:path';

import * as yaml from 'js-yaml';
import { parseDocument } from 'yaml';
import { z } from 'zod';

import { matchFrontMatter } from './utils/frontMatter.js';
import { fsUtil } from './utils/fsUtil.js';

// A value that states nothing (no value, blank text, an empty list, a blank item) is accepted and
// rendered as absent: only text that would otherwise be dropped unnoticed makes the front matter invalid.
const textSchema = z.string().trim().nullish();
const listSchema = z.array(textSchema).transform((items) => items.filter(Boolean) as string[]);

const projectDirectionSchema = z.strictObject({
  purpose: textSchema,
  goals: listSchema.nullish(),
  nonGoals: listSchema.nullish(),
  milestones: listSchema.nullish(),
});

export type ProjectDirection = z.infer<typeof projectDirectionSchema>;

/** Whether `writeProjectDirectionComment` defines the keys in the front matter of `README.md`. */
export async function hasProjectDirectionComment(rootDirPath: string): Promise<boolean> {
  const readme = await fsUtil.readFileConfinedIfExists(path.resolve(rootDirPath, 'README.md'));
  return !!parseCommentableFrontMatter(readme ?? '');
}

/** Throws when the front matter of `README.md` is invalid, which the CLI reports before changing anything. */
export async function readProjectDirection(rootDirPath: string): Promise<ProjectDirection> {
  const readme = await fsUtil.readFileConfinedIfExists(path.resolve(rootDirPath, 'README.md'));
  const frontMatter = matchFrontMatter(readme?.replace(/^﻿/u, '') ?? '');
  // js-yaml throws on a body that holds no document, which states nothing rather than something invalid.
  if (!frontMatter || /^(?:\s*(?:#.*)?(?:\r?\n|$))*$/u.test(frontMatter.body)) return {};
  try {
    return projectDirectionSchema.parse(yaml.load(frontMatter.body) ?? {});
  } catch (error) {
    throw new Error(`The front matter of README.md is invalid: ${String(error)}`, { cause: error });
  }
}

const PROJECT_DIRECTION_COMMENT = `Maintained by wbfy. Write these keys only from what the project's owners have stated, never inferred from the code:
- purpose (text): whose situation the project exists to change, and how
- goals (list): the conditions under which the purpose is realized, highest priority first
- nonGoals (list): what is deliberately left out
- milestones (list): the checkpoints on the way to the goals, each a capability to ship or a business result to reach that can be decided as reached or not, as a target without its current value, in the order to reach them; delete a milestone once it is reached
Each list holds at most five items.`;

/**
 * Puts the definition of the front matter keys at the top of the front matter of `README.md`, where
 * whoever edits them reads it. wbfy owns every comment line above the first key; a README without
 * front matter is returned unchanged.
 */
export function writeProjectDirectionComment(readme: string, isPublicRepo: boolean): string {
  const parsed = parseCommentableFrontMatter(readme);
  if (!parsed) {
    if (matchFrontMatter(readme)) {
      console.warn(
        'Skipped writing the comment of the front matter of README.md because it is not a single YAML mapping.'
      );
    }
    return readme;
  }
  const { document, frontMatter } = parsed;
  const bodyStart = frontMatter.block.indexOf('\n') + 1;
  const firstKeyOffset = document.contents?.range?.[0];
  // Replace whole lines only: the first key's own indentation must stay with it.
  const commentEnd =
    firstKeyOffset === undefined ? frontMatter.body.length : frontMatter.body.lastIndexOf('\n', firstKeyOffset - 1) + 1;
  const lineEnding = readme.includes('\r\n') ? '\r\n' : '\n';
  const comment =
    `${PROJECT_DIRECTION_COMMENT}${isPublicRepo ? '\nThis repository is public: write here only what may be public.' : ''}`
      .split('\n')
      .map((line) => `# ${line}${lineEnding}`)
      .join('');
  return readme.slice(0, bodyStart) + comment + readme.slice(bodyStart + commentEnd);
}

/**
 * The front matter that `writeProjectDirectionComment` comments: one without a byte order mark
 * before it, YAML errors, or a document marker inside it.
 */
function parseCommentableFrontMatter(
  readme: string
): { document: ReturnType<typeof parseDocument>; frontMatter: { block: string; body: string } } | undefined {
  const frontMatter = matchFrontMatter(readme);
  if (!frontMatter) return undefined;
  const document = parseDocument(frontMatter.body);
  return document.errors.length > 0 || document.directives.docStart ? undefined : { document, frontMatter };
}
