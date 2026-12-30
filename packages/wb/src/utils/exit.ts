import { colorize } from './colorize.js';

export function exitWithError(message: string): never {
  console.error(colorize('red', message));
  process.exit(1);
}
