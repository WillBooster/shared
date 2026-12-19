import path from 'node:path';

// The `/src` entry (a declared export) lets this workspace consumer use the sources without
// building shared-lib first, as every other import of it in this package does.
import {
  BUG_ISSUE_SECTIONS,
  CHANGE_ISSUE_SECTIONS,
  PULL_REQUEST_SECTIONS,
  renderSectionTemplate,
} from '@willbooster/shared-lib/src';

import { getDefaultProseLanguage, LANGUAGE_BOUND_TEXT_EXCEPTION } from '../generators/agents.js';
import { logger } from '../logger.js';
import type { PackageConfig } from '../packageConfig.js';
import { runAllWithConcurrencyLimit } from '../utils/concurrencyLimit.js';
import { fsUtil } from '../utils/fsUtil.js';

const ISSUE_SUBMISSION_NOTE =
  'Title the issue with the Conventional Commits prefix that fits the change, and submit only the content below the front matter as the body.';

const generateTemplates = (prLanguageNote: string, issueLanguageNote: string): Record<string, string> => ({
  'pull_request_template.md': `
Close #<IssueNumber>

<!-- Keep the Close line only when this PR resolves an existing issue. Write for a reviewer who has not followed the work.${prLanguageNote} Scale each section to the change, from a sentence to numbered subsections, and delete these comments. -->

${renderSectionTemplate(PULL_REQUEST_SECTIONS)}
`.trim(),
  'ISSUE_TEMPLATE/bug.md': `
---
name: Bug / Problem
about: Something behaves wrongly
title: 'fix: '
---

<!-- ${ISSUE_SUBMISSION_NOTE} Keep Problem and Proposal; delete Evidence or Impact when they add nothing.${issueLanguageNote} Delete these comments. -->

${renderSectionTemplate(BUG_ISSUE_SECTIONS)}
`.trim(),
  'ISSUE_TEMPLATE/change.md': `
---
name: Change / Feature
about: Propose a change that a third party could implement without asking a question
title: 'feat: '
---

<!-- ${ISSUE_SUBMISSION_NOTE} Keep the first three sections for any change and add the others as the change grows; a large change fills all of them (spec-booster reviews against this list).${issueLanguageNote} Delete these comments. -->

${renderSectionTemplate(CHANGE_ISSUE_SECTIONS)}
`.trim(),
  'ISSUE_TEMPLATE/config.yml': 'blank_issues_enabled: true',
});

export async function generateGitHubTemplates(config: PackageConfig): Promise<void> {
  return logger.functionIgnoringException('generateGitHubTemplates', async () => {
    // Templates are repository-level files, so a direct workspace-child invocation must not create them.
    if (!config.isRoot) {
      return;
    }

    const [prLanguageNote, issueLanguageNote] =
      getDefaultProseLanguage(config) === 'Japanese'
        ? [
            ` Write the title in English and the body in Japanese, ${LANGUAGE_BOUND_TEXT_EXCEPTION}, keeping the headings as they are.`,
            ` Write in Japanese, ${LANGUAGE_BOUND_TEXT_EXCEPTION}, keeping the headings as they are.`,
          ]
        : [
            ` Write in English, ${LANGUAGE_BOUND_TEXT_EXCEPTION}.`,
            ` Write in English, ${LANGUAGE_BOUND_TEXT_EXCEPTION}.`,
          ];
    await runAllWithConcurrencyLimit(
      Object.entries(generateTemplates(prLanguageNote, issueLanguageNote)).map(([fileName, content]) => {
        const filePath = path.resolve(config.dirPath, '.github', fileName);
        return () => fsUtil.generateFile(filePath, content);
      })
    );
  });
}
