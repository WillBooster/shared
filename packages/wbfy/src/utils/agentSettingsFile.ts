import merge from 'deepmerge';

import { fsUtil } from './fsUtil.js';
import { jsoncUtil } from './jsoncUtil.js';

/**
 * Merges `newSettings` into an agent's JSON settings file. Returns false when the file was skipped
 * because the agent would not read it after the rewrite.
 */
export async function mergeAgentSettingsFile(
  filePath: string,
  newSettings: object,
  acceptsComments: boolean | 'full-line',
  obsoleteItems: readonly unknown[] = []
): Promise<boolean> {
  const existingContent = await fsUtil.readFileIfExists(filePath);
  let existingSettings: Record<string, unknown> = {};
  if (existingContent !== undefined) {
    // An agent ignores its whole settings file when the file breaks the grammar the agent reads it
    // with, so wbfy leaves such a file to the developer to repair rather than rewriting it into a
    // file the agent still ignores: comments are tolerated only where the agent strips them, and
    // trailing commas nowhere, since both agents parse with JSON.parse in the end. Comment-only
    // content is checked too, because it is kept as a header above the generated object.
    if (acceptsComments !== true && jsoncUtil.containsComment(existingContent, acceptsComments === 'full-line')) {
      console.warn(`Skipped updating ${filePath} because this agent does not strip all comments present in the file.`);
      return false;
    }
    if (!jsoncUtil.isTriviaOnly(existingContent)) {
      const parsedSettings = jsoncUtil.parseObjectIgnoringError<Record<string, unknown>>(existingContent, false);
      if (!parsedSettings) {
        console.warn(
          `Skipped updating ${filePath} because the existing content is not a strict JSON object (a trailing comma, for example, is not allowed).`
        );
        return false;
      }
      existingSettings = parsedSettings;
    }
  }
  const settings = merge(existingSettings, newSettings, {
    arrayMerge: (target: unknown[], source: unknown[]) => {
      const kept = target.filter((item) => !obsoleteItems.some((obsolete) => isSameItem(item, obsolete)));
      return [...kept, ...source.filter((item) => !kept.some((existing) => isSameItem(existing, item)))];
    },
  });
  // Only the properties whose value changes are rewritten, so the file keeps its own formatting
  // and, where the agent allows them, its comments.
  const { content, keysLosingComments } = jsoncUtil.stringifyPreservingTrivia(existingContent, settings);
  if (!(await fsUtil.generateFile(filePath, content))) return false;

  for (const key of keysLosingComments) {
    console.warn(`Comments inside "${key}" were dropped while rewriting it in ${filePath}.`);
  }
  return true;
}

function isSameItem(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}
