import fs from 'node:fs';
import path from 'node:path';

/** Names the annotation. The agentic-workflows dashboard repeats a failed deploy only if its job has it. */
const ANNOTATION_TITLE = 'wb-deploy-unchanged';

/**
 * Annotates the GitHub Actions job if wb fails before the job has changed anything that is deployed, so that repeating
 * it is safe. A process that is killed leaves no annotation, which stands for a deploy that may have changed something.
 */
export function annotateUnchangedDeployOnFailure(): void {
  const markPath = getMarkPath();
  if (!markPath) return;
  process.once('exit', (code) => {
    if (code !== 0 && !fs.existsSync(markPath)) {
      console.info(
        `\n::notice title=${ANNOTATION_TITLE}::The deploy failed before it changed anything that is deployed.`
      );
    }
  });
}

/** Must precede the first step that changes what is deployed, including variables and databases. */
export function markDeployChanging(): void {
  const markPath = getMarkPath();
  if (markPath) fs.writeFileSync(markPath, '');
}

/** A file, since a job may deploy several packages in turn; GitHub empties the directory for each job. */
function getMarkPath(): string | undefined {
  const { GITHUB_ACTIONS, RUNNER_TEMP } = process.env;
  return GITHUB_ACTIONS && RUNNER_TEMP ? path.join(RUNNER_TEMP, 'wb-deploy-changing') : undefined;
}
