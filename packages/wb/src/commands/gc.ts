import { defineCommand } from '@willbooster/args';

import { detectGcMode, runGc } from '../gc.js';
import { sharedOptions } from '../sharedOptions.js';

export const gcCommand = defineCommand({
  name: 'gc',
  description: 'Remove stale temporary files, worktrees, and build artifacts',
  epilogue: 'Cleans under the ghq root locally, or stale job workspaces on a CI runner.',
  options: sharedOptions,
  run(argv) {
    const mode = detectGcMode();
    if (mode) runGc(mode, !!argv.dryRun);
  },
});
