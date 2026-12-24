import { options } from './options.js';

class Logger {
  /** The steps that failed in the repository being processed, whose version badge they withhold. */
  readonly failedSteps = new Set<string>();

  async functionIgnoringException(name: string, func: () => Promise<void>): Promise<void> {
    if (options.isVerbose) {
      console.info(`--------- ${name} start ---------`);
    }
    try {
      await func();
    } catch (error) {
      this.failedSteps.add(name);
      console.info(`Error occurred in ${name}: ${error instanceof Error ? error.stack : String(error)}}`);
    }
    if (options.isVerbose) {
      console.info(`---------- ${name} end ----------`);
    }
  }
}

export const logger = new Logger();
