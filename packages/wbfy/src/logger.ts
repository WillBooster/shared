import { options } from './options.js';

class Logger {
  /** The steps that failed in the repository being processed, whose version badge they withhold. */
  readonly failedSteps = new Set<string>();

  async functionIgnoringException(name: string, func: () => Promise<void>): Promise<void> {
    if (!(await this.bestEffortFunction(name, func))) this.failedSteps.add(name);
  }

  /** For a step whose failure must not withhold the version badge. Returns whether it succeeded. */
  async bestEffortFunction(name: string, func: () => Promise<void>): Promise<boolean> {
    let succeeded = true;
    if (options.isVerbose) {
      console.info(`--------- ${name} start ---------`);
    }
    try {
      await func();
    } catch (error) {
      succeeded = false;
      console.info(`Error occurred in ${name}: ${error instanceof Error ? error.stack : String(error)}}`);
    }
    if (options.isVerbose) {
      console.info(`---------- ${name} end ----------`);
    }
    return succeeded;
  }
}

export const logger = new Logger();
