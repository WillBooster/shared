import { WriteStream } from 'node:tty';
import { styleText } from 'node:util';

type Format = Parameters<typeof styleText>[0];

/**
 * Whether stdout supports colors also decides for the messages that go to stderr.
 * Each line is styled on its own because GitHub Actions resets styles at the start of a line.
 */
export function colorize(format: Format, text: string): string {
  // Left to itself, styleText prints a warning to stderr when FORCE_COLOR overrides NO_COLOR.
  const { FORCE_COLOR } = process.env;
  const isForced = FORCE_COLOR !== undefined;
  if (isForced && WriteStream.prototype.getColorDepth({ FORCE_COLOR }) === 1) return text;
  return text.replaceAll(/.+/g, (line) => styleText(format, line, { validateStream: !isForced }));
}
