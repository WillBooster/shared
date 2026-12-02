import assert from 'node:assert';
import { isDeepStrictEqual } from 'node:util';

import { parse as parseToml } from 'smol-toml';

/**
 * Sets `key = "value"` in the `[table]` section with a line edit, so comments and every other
 * setting are kept as written; a missing section or key is added.
 * Dotted keys and sub-tables are rejected rather than returning content the parser disagrees with.
 */
export function setTomlTableString(content: string, table: string, key: string, value: string): string {
  return setTomlTableValue(content, table, key, value);
}

export function setTomlTableValue(
  content: string,
  table: string,
  key: string,
  value: string | string[] | Record<string, string | string[]>
): string {
  const literal =
    typeof value === 'string' || Array.isArray(value)
      ? JSON.stringify(value)
      : `{ ${Object.entries(value)
          .map(([name, entry]) => `${name} = ${JSON.stringify(entry)}`)
          .join(', ')} }`;
  const newContent = replaceTomlTableValue(content, table, key, literal);
  const expected = parseToml(content);
  const section = (expected[table] ??= parseToml(''));
  Object.assign(section, { [key]: parseToml(`value = ${literal}`).value });
  assert.ok(
    isDeepStrictEqual(readTomlDocument(newContent), expected),
    `Write ${key} as one \`${key} = ...\` line under the [${table}] header.`
  );
  return newContent;
}

function replaceTomlTableValue(content: string, table: string, key: string, literal: string): string {
  const line = `${key} = ${literal}`;
  const eol = /\r?\n/u.exec(content)?.[0] ?? '\n';
  const header = findTomlLine(content, new RegExp(String.raw`^\[${table}\][\t ]*(?:#.*)?$`, 'gmu'));
  if (!header) return `${content && `${content.trimEnd()}${eol}${eol}`}[${table}]${eol}${line}${eol}`;

  const nextHeader = findTomlLine(content, /^\[/gmu, header.index + header[0].length);
  const end = nextHeader?.index ?? content.length;
  const section = content.slice(header.index, end);
  // Blank lines and comments that end the section lead the next table, so a new line goes above them.
  const linesEnd = /(?:\r?\n[\t ]*(?:#.*)?)*$/u.exec(section)?.index ?? section.length;
  const match = findTomlLine(section, new RegExp(`^${key} = .*$`, 'gmu'));
  const newSection = match
    ? replaceAssignment(section, match, line)
    : `${section.slice(0, linesEnd)}${eol}${line}${section.slice(linesEnd)}`;
  return content.slice(0, header.index) + newSection + content.slice(end);
}

function findTomlLine(content: string, pattern: RegExp, start = 0): RegExpExecArray | undefined {
  pattern.lastIndex = start;
  for (const match of content.matchAll(pattern)) {
    try {
      // A header or assignment inside a multiline value has an incomplete TOML prefix.
      parseToml(content.slice(0, match.index));
      return match;
    } catch {
      continue;
    }
  }
  return undefined;
}

function replaceAssignment(section: string, match: RegExpExecArray, line: string): string {
  // Bun formats generated inline tables with multiline arrays. Replace the complete
  // assignment so the formatter's continuation lines cannot survive a pin update.
  const start = match.index;
  let end = start + match[0].length;
  while (true) {
    try {
      parseToml(section.slice(start, end));
      break;
    } catch {
      const nextLine = section.indexOf('\n', end);
      if (nextLine === -1) throw new Error('Cannot find the end of a TOML assignment.');
      const nextEnd = section.indexOf('\n', nextLine + 1);
      end = nextEnd === -1 ? section.length : nextEnd - Number(section[nextEnd - 1] === '\r');
    }
  }
  const precedingLines = section.slice(start, end).split('\n').slice(0, -1).join('\n');
  assert.ok(
    ![...precedingLines.matchAll(/"(?:\\.|[^"\\])*"|'[^']*'|(#.*)/gu)].some((token) => token[1]),
    'Comments inside a multiline TOML assignment cannot be preserved; move them above the assignment.'
  );
  const comment = /[\t ]*#.*$/u.exec(section.slice(start, end).split('\n').at(-1) ?? '')?.[0] ?? '';
  return `${section.slice(0, start)}${line}${comment}${section.slice(end)}`;
}

function readTomlDocument(content: string): Record<string, unknown> | undefined {
  try {
    return parseToml(content);
  } catch {
    return undefined;
  }
}
