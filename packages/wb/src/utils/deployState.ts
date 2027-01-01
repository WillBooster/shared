import fs from 'node:fs';
import path from 'node:path';

/**
 * Tells the job that `wb deploy` ran, so that the absence of a change is known. The shared deploy workflow reads the files
 * after a failure and reports whether wb changed anything. They say nothing about what else the deploy script does.
 */
export function recordDeployStart(): void {
  createJobFile('wb-deploy-started');
}

/** Must precede the first step that changes what is deployed, including variables and databases. */
export function recordDeployChange(): void {
  createJobFile('wb-deploy-changing');
}

/**
 * The files belong to the job, which may retry a deploy or deploy several packages, also in parallel, so none is ever
 * replaced. GitHub empties the directory for each job.
 */
function createJobFile(name: string): void {
  const { GITHUB_ACTIONS, RUNNER_TEMP } = process.env;
  if (GITHUB_ACTIONS && RUNNER_TEMP) fs.writeFileSync(path.join(RUNNER_TEMP, name), '');
}
