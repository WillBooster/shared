import fs from 'node:fs';
import path from 'node:path';

/** Records that the job has deployed nothing so far, unless an earlier `wb deploy` of the job has recorded more. */
export function recordUnchangedDeploy(): void {
  const statePath = getStatePath();
  if (!statePath) return;
  try {
    // Exclusive, since a deploy of another package may run in parallel and already have recorded a change.
    fs.writeFileSync(statePath, 'unchanged', { flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
}

/** Must precede the first step that changes what is deployed, including variables and databases. */
export function recordChangingDeploy(): void {
  const statePath = getStatePath();
  if (statePath) fs.writeFileSync(statePath, 'changing');
}

/**
 * The shared deploy workflow reads the file after a failure to tell whether the job can be repeated blindly. It belongs to
 * the job, which may retry a deploy or deploy several packages; GitHub empties the directory for each job.
 */
function getStatePath(): string | undefined {
  const { GITHUB_ACTIONS, RUNNER_TEMP } = process.env;
  return GITHUB_ACTIONS && RUNNER_TEMP ? path.join(RUNNER_TEMP, 'wb-deploy-state') : undefined;
}
