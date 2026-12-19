/**
 * A section of a PR or issue body: its heading and what the section must state. `requirement`
 * starts lowercase and ends without punctuation, so that it reads both as a placeholder sentence
 * (capitalized, with a period appended) and as a checklist clause after the heading. `guidance`
 * holds whole sentences that only the template's placeholder comment adds after the requirement.
 */
export interface TemplateSection {
  readonly heading: string;
  readonly requirement: string;
  readonly guidance?: string;
}

const REQUIREMENTS_SOURCE_RULES = `Take the Requirements section's requested lines from the requester's instructions (issue, PR messages, requesting conversation) in their terms, each a statement this PR's merged diff and behavior decide; follow, but never record, instructions on doing the work (e.g., which or how many PRs to open, which workflow to run). Never infer a requirement from the diff: if none states the request, write \`required: not recorded — ask the requester\` as the only request-derived line (besides \`required\` lines for existing contracts) and say so in Notes. Never drop or weaken a \`required\` line to fit the diff: keep an unsatisfied one and say so in Notes.`;

const REQUIREMENTS_UPDATE_RULE_PREFIX = 'When updating a Requirements section, ';

const REQUIREMENTS_UPDATE_DETAILS = `never mark when a line was added (e.g., "(added)"), and without instructions, keep requester-derived lines unchanged. In Notes, state in one sentence a change of direction needed to understand the current design. Write afresh a section that merely describes the implementation or holds only the placeholder or a \`required: not recorded\` line.`;

/** Sections of a pull request body, in the order they appear in the PR template. */
export const PULL_REQUEST_SECTIONS: readonly TemplateSection[] = [
  {
    heading: 'Why',
    requirement: 'the problem, with the numbers or observations behind it, and why this approach over the alternatives',
  },
  {
    heading: 'Requirements',
    requirement:
      "the requirements in force now, one per line, each marked `required` (asked for by the requester, or an existing contract callers depend on) or `chosen` (the implementer's own decision with the reason that decided it, which a simpler design may replace), in the requester's terms; when the instruction or decision behind a line changes, rewrite or remove that line in place instead of adding one beside it",
    guidance: `${REQUIREMENTS_SOURCE_RULES} ${REQUIREMENTS_UPDATE_RULE_PREFIX}${REQUIREMENTS_UPDATE_DETAILS}`,
  },
  {
    heading: 'Customer Summary',
    requirement:
      'behavior, workflow, or user-visible changes, written for readers who know nothing about the implementation',
  },
  {
    heading: 'Technical Summary',
    requirement:
      'decisions and their reasons, data flow, where to look (the files that matter most), and what to check hardest: the parts whose correctness is argued rather than proven',
  },
  {
    heading: 'Testing',
    requirement: 'commands run, tests added, and what was NOT exercised and why',
  },
  {
    heading: 'Notes',
    requirement: 'known limitations, compatibility and migration, follow-up work; delete this section if there is none',
  },
];

const PULL_REQUEST_TEMPLATE_RULE_PREFIX =
  "- Base every PR body on `.github/pull_request_template.md`, even when a skill or workflow supplies its own skeleton: keep the template's headings in order";

const ISSUE_CLOSING_RULE = '- Start the body with `Close #<n>` only when the PR resolves an existing issue.';

/**
 * How a tool that writes or rewrites a PR body fills the Requirements section of
 * `PULL_REQUEST_SECTIONS`, as markdown bullets for an agent's instructions. Skills that draft PR
 * bodies render this text instead of restating it, so the writers and the reviewers that read the
 * section as the boundary a fix must keep never disagree on what a line means.
 */
export const PULL_REQUEST_REQUIREMENTS_RULES = `- Requirements section: one line per requirement in force now, each marked \`required\` (asked for, or an existing contract callers depend on) or \`chosen\` (your own decision with the reason that decided it, which a simpler design may replace), placed where the template puts it; when the template has no such heading, right after the issue-closing line, or at the top of the body when there is none.
- ${REQUIREMENTS_SOURCE_RULES}
- ${REQUIREMENTS_UPDATE_RULE_PREFIX}keep each line until the requester overrides or withdraws the instruction behind it or the decision behind it changes, then rewrite or remove that line in place instead of adding one beside it; ${REQUIREMENTS_UPDATE_DETAILS}`;

/**
 * The complete rules for writing a PR body, as markdown bullets for an agent's instructions. Stated
 * once here and rendered by every PR-drafting skill so the writers
 * cannot drift apart; the template-less branches let the same text serve any repository.
 */
export const PULL_REQUEST_BODY_RULES = `${PULL_REQUEST_TEMPLATE_RULE_PREFIX}, fill each section with what its placeholder comment asks for at a length fitting the change (a sentence for a small change, numbered subsections for a large one), and delete the placeholder comments and an empty Notes section. Without a template, use no fixed headings: state the scope, the motivation, and the verification concisely.
${ISSUE_CLOSING_RULE}
${PULL_REQUEST_REQUIREMENTS_RULES}`;

/**
 * `PULL_REQUEST_BODY_RULES` for a repository whose PR template wbfy generates from
 * `PULL_REQUEST_SECTIONS`: that template's comments state everything else, including the
 * issue-closing line and the Requirements rules, so only the pointer to the template remains.
 */
export const GENERATED_TEMPLATE_PULL_REQUEST_BODY_RULES =
  "- Base every PR body, also when updating one, on `.github/pull_request_template.md`, even when a skill or workflow supplies its own skeleton: keep the template's headings in order and follow its comments.";

/**
 * How a tool that creates an issue derives it from the repository's issue templates, as markdown
 * bullets for an agent's instructions; shared by the same writers as `PULL_REQUEST_BODY_RULES`.
 * Guidance the templates state in their own placeholder comments (which sections to keep, deleting
 * the comments) is deliberately not repeated here, since the writer reads the template anyway.
 */
export const ISSUE_TEMPLATE_RULES = `- Follow the closest template under \`.github/ISSUE_TEMPLATE/\`: \`bug.md\` for wrong behavior, \`change.md\` for anything to build or alter; a question or note fitting neither, or a repository without templates, needs no template.
- Title: a Conventional Commits prefix for the type that fits the change (\`feat:\`, \`fix:\`, \`refactor:\`, \`docs:\`, \`chore:\`, ...).
- The YAML front matter between the \`---\` lines is metadata, not body text: submit only the content below the closing \`---\` as the body.`;

/**
 * `ISSUE_TEMPLATE_RULES` as one bullet for a repository whose issue templates wbfy generates: each
 * template's front matter (`about`) says which issues it fits, and its comments state the title
 * and body rules.
 */
export const GENERATED_TEMPLATE_ISSUE_RULES =
  '- Base each issue on the closest template under `.github/ISSUE_TEMPLATE/` (none for a question or note that fits no template) and follow its comments.';

/** Sections of a bug report, in the order they appear in the issue template. */
export const BUG_ISSUE_SECTIONS: readonly TemplateSection[] = [
  { heading: 'Problem', requirement: 'what happens, and what should happen instead' },
  { heading: 'Evidence', requirement: 'reproduction steps, logs, run IDs, or links' },
  { heading: 'Impact', requirement: 'who or what is affected, and how badly' },
  { heading: 'Proposal', requirement: 'the fix you have in mind, and the root cause if known' },
];

/**
 * Sections a change specification must settle before a third party can implement it, defined
 * once so that the issue template and any tool that drafts or reviews specifications against
 * these sections cannot drift apart; checklist consumers render it with `renderSectionChecklist`.
 * The first three sections suffice for a small change, so they come first.
 */
export const CHANGE_ISSUE_SECTIONS: readonly TemplateSection[] = [
  {
    heading: 'Background and goal',
    requirement: 'the problem being solved, for whom, and what outcome counts as success',
  },
  {
    heading: 'Behavior',
    requirement:
      'every user- or caller-observable behavior, including inputs, outputs, error cases, edge cases, and interactions with existing behavior, stated precisely enough that two implementers would build the same thing',
  },
  {
    heading: 'Acceptance criteria',
    requirement:
      'checkable conditions (Given/When/Then or an equivalent) that decide whether the implementation is done',
  },
  {
    heading: 'Scope and non-goals',
    requirement: 'what the change covers and what it deliberately leaves out, so an implementer knows where to stop',
  },
  {
    heading: 'Design constraints',
    requirement:
      'the data, API, schema, UI, and configuration changes, naming, and the existing code or conventions the implementation must fit — as far as the writer intends to constrain them, with everything else explicitly left to the implementer',
  },
  {
    heading: 'Compatibility and migration',
    requirement: 'what existing data, users, callers, or configurations are affected and how the transition happens',
  },
  {
    heading: 'Verification',
    requirement: 'how the change is tested or demonstrated, including what needs no test and why',
  },
  {
    heading: 'Open questions',
    requirement: 'undecided points, each with its options; empty once the specification is implementable',
  },
];

/** Renders sections as markdown bullets (`- **Heading**: requirement`). */
export function renderSectionChecklist(sections: readonly TemplateSection[]): string {
  return sections.map((section) => `- **${section.heading}**: ${section.requirement}`).join('\n');
}

/** Renders sections as markdown headings, each followed by its requirement and guidance as a placeholder comment. */
export function renderSectionTemplate(sections: readonly TemplateSection[]): string {
  return sections
    .map(
      (section) =>
        `## ${section.heading}\n\n<!-- ${section.requirement.charAt(0).toUpperCase()}${section.requirement.slice(1)}.${section.guidance ? ` ${section.guidance}` : ''} -->`
    )
    .join('\n\n');
}
