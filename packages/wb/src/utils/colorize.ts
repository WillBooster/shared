import { styleText } from 'node:util';

/**
 * Whether stdout supports colors also decides for the messages that go to stderr.
 * Each line is styled on its own because GitHub Actions resets styles at the start of a line.
 */
export function colorize(format: Parameters<typeof styleText>[0], text: string): string {
  return text.replaceAll(/.+/g, (line) => styleText(format, line));
}
