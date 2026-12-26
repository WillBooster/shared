import { type JsoncDocument, parse, parseDocument } from '@willbooster/jsonc';

export const jsoncUtil = {
  isTriviaOnly(content: string): boolean {
    return readDocument(content)?.hasIn([]) === false;
  },

  parseObjectIgnoringError<T extends object>(content: string, allowTrailingComma = true): T | undefined {
    try {
      const value = parse(content, { allowTrailingComma });
      return value && typeof value === 'object' && !Array.isArray(value) ? (value as T) : undefined;
    } catch {
      return;
    }
  },

  containsComment(content: string, allowFullLineComments = false): boolean {
    return (
      readDocument(content)
        ?.getComments()
        .some(({ text, offset, isFullLine }) => {
          if (!allowFullLineComments || !isFullLine || !text.startsWith('//')) return true;
          // The agent strips whole lines delimited by LF or CRLF only.
          const end = offset + text.length;
          return content[end] === '\r' && content[end + 1] !== '\n';
        }) ?? false
    );
  },

  stringifyPreservingTrivia(
    oldContent: string | undefined,
    settings: Record<string, unknown>
  ): { content: string; keysLosingComments: string[] } {
    const document = parseDocument(oldContent?.replace(/^\uFEFF/u, '') ?? '');
    const keysLosingComments: string[] = [];
    if (!document.hasIn([])) {
      document.setIn([], settings);
    } else {
      for (const [key, value] of Object.entries(settings)) {
        const before = document.getComments([key]);
        if (value === undefined) document.delete(key);
        else document.set(key, value);
        if (before.length > document.getComments([key]).length) keysLosingComments.push(key);
      }
    }
    return { content: document.toString(), keysLosingComments };
  },
};

function readDocument(content: string): JsoncDocument | undefined {
  try {
    return parseDocument(content);
  } catch {
    return;
  }
}
