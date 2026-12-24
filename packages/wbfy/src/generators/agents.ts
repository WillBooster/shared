import fs from 'node:fs';
import path from 'node:path';

import {
  findWillBoosterOrganization,
  GENERATED_TEMPLATE_ISSUE_RULES,
  GENERATED_TEMPLATE_PULL_REQUEST_BODY_RULES,
} from '@willbooster/shared-lib/src';
import fg from 'fast-glob';

import { enablesViteReactCompiler } from '../fixers/viteConfig.js';
import { logger } from '../logger.js';
import type { PackageConfig } from '../packageConfig.js';
import type { ProductDirection, ProjectDirection } from '../projectDirection.js';
import { readProjectDirection } from '../projectDirection.js';
import { runAllWithConcurrencyLimit } from '../utils/concurrencyLimit.js';
import { fsUtil } from '../utils/fsUtil.js';
import { spawnAndReturnStatus } from '../utils/spawnUtil.js';

export const LANGUAGE_BOUND_TEXT_EXCEPTION =
  'except text whose language is part of what the code handles (e.g., UI strings, test inputs)';

export async function generateAgentInstructions(rootConfig: PackageConfig, allConfigs: PackageConfig[]): Promise<void> {
  return logger.functionIgnoringException('generateAgentInstructions', async () => {
    if (!rootConfig.isRoot) return;

    const agentsMdContent = await buildAgentsMd(rootConfig, allConfigs);
    // Cursor reads AGENTS.md itself, and its CLI applies it alongside `.cursor/rules`, so the
    // former copy in `.cursor/rules/general.mdc` only duplicated these instructions.
    await runAllWithConcurrencyLimit([
      () => fsUtil.generateFile(path.resolve(rootConfig.dirPath, 'AGENTS.md'), agentsMdContent),
      () => fsUtil.removeConfined(path.resolve(rootConfig.dirPath, 'CLAUDE.md')),
      () => fsUtil.removeConfined(path.resolve(rootConfig.dirPath, 'GEMINI.md')),
      () => fsUtil.removeConfined(path.resolve(rootConfig.dirPath, '.cursor/rules/general.mdc')),
    ]);
  });
}

/** Whether a run would change the root's `AGENTS.md`, which this check leaves as it is. */
export async function wouldAgentsMdChange(rootConfig: PackageConfig, allConfigs: PackageConfig[]): Promise<boolean> {
  if (!rootConfig.isRoot) return false;

  const agentsMdPath = path.resolve(rootConfig.dirPath, 'AGENTS.md');
  const currentContent = await fsUtil.readFileIfExists(agentsMdPath);
  if (currentContent === undefined) return true;

  const generatedContent = await buildAgentsMd(rootConfig, allConfigs);
  if (currentContent.trim() === generatedContent.trim()) return false;

  // The file on disk went through the cleanup that ends a run, which rewrites some texts (e.g.,
  // spaces between Japanese and Latin letters), so only a file cleaned up the same way is comparable.
  // That cleanup needs the repository's dependencies, which a fresh clone lacks.
  if (!fs.existsSync(path.resolve(rootConfig.dirPath, 'node_modules'))) {
    await spawnAndReturnStatus('bun', ['install', '--frozen-lockfile'], rootConfig.dirPath);
  }
  // Were this check killed, a bare candidate left behind would look applied to the next run.
  const candidateMarker = '\n\n<!-- wbfy is checking this file. Run wbfy again if this line remains. -->\n';
  try {
    await fsUtil.writeFileConfined(agentsMdPath, generatedContent.trim() + candidateMarker);
    await spawnAndReturnStatus('bun', ['cleanup', 'AGENTS.md'], rootConfig.dirPath);
    return (await fsUtil.readFileIfExists(agentsMdPath)) !== currentContent.trim() + candidateMarker;
  } finally {
    // A run that fails before generating the other files must not look applied when it is retried.
    await fsUtil.writeFileConfined(agentsMdPath, currentContent);
  }
}

/** The owners' limit on the size of `AGENTS.md`, generated part and `AGENTS_EXTRA.md` together. */
export const AGENTS_MD_MAX_BYTES = 20_000;

/**
 * Returns false, after reporting the sizes on disk, when the root's `AGENTS.md` exceeds
 * `AGENTS_MD_MAX_BYTES`; call it after every step that may rewrite the file (e.g., formatting).
 */
export async function checkAgentsMdSize(rootConfig: PackageConfig): Promise<boolean> {
  if (!rootConfig.isRoot) return true;

  const totalBytes = await readAgentsMdBytes(rootConfig.dirPath);
  if (totalBytes <= AGENTS_MD_MAX_BYTES) return true;

  const extraBytes = await readFileSize(path.resolve(rootConfig.dirPath, 'AGENTS_EXTRA.md'));
  console.error(
    `${path.resolve(rootConfig.dirPath, 'AGENTS.md')} is ${totalBytes} bytes (generated part: ${totalBytes - extraBytes}, AGENTS_EXTRA.md: ${extraBytes}), over the limit of ${AGENTS_MD_MAX_BYTES}. Shorten it by at least ${totalBytes - AGENTS_MD_MAX_BYTES} bytes, in AGENTS_EXTRA.md (e.g., by moving rules that only some tasks need into project skills under .agents/skills) or in the purpose and goals of the README.md front matter, and re-run wbfy.`
  );
  return false;
}

/** The content of the root's `AGENTS.md`: the generated instructions followed by `AGENTS_EXTRA.md`. */
export async function buildAgentsMd(rootConfig: PackageConfig, allConfigs: PackageConfig[]): Promise<string> {
  const codingStyle = generateAgentCodingStyle(rootConfig, allConfigs);
  const direction = await readProjectDirection(rootConfig.dirPath);
  const extraContent = await readAgentsExtraContent(rootConfig.dirPath);
  const packageManager = 'bun';
  const description = rootConfig.packageJson?.description;
  const projectInformation = renderProjectInformation(direction);
  const coAuthorInstruction = rootConfig.isWillBoosterRepo
    ? ` End the commit message with a blank line followed by \`${getWillBoosterCoAuthorTrailer('AGENT_NAME')}\`, replacing only \`AGENT_NAME\` with your agent name (e.g., \`Claude Code\`), the only AI attribution to add.`
    : '';
  const languageInstruction =
    getDefaultProseLanguage(rootConfig) === 'Japanese'
      ? `\n- Unless instructed otherwise, write issues, PR bodies, review comments, and documentation for people (README, \`docs/\`) in Japanese, and every other artifact (including commit messages, PR titles, identifiers, code comments, JSDoc, and agent instructions) in English, ${LANGUAGE_BOUND_TEXT_EXCEPTION}.`
      : `\n- Write every artifact in English, ${LANGUAGE_BOUND_TEXT_EXCEPTION}.`;
  const workspaceOption = allConfigs.length > 1 ? '; `-w packages/example` for a workspace' : '';
  const projectName = rootConfig.packageJson?.name || path.basename(path.resolve(rootConfig.dirPath));
  // wbfy generates the PR and issue templates in the same run, and their comments state the rest.
  const baseContent = `
## Project Information

- Name: \`${projectName}\`${description ? `\n- Description: ${description}` : ''}
- Package Manager: ${packageManager}${projectInformation.listItems}
- This codebase is yours: how it's built is your call, and you'll keep building on it; what it's for is set by ${projectInformation.reference}the requester.${projectInformation.productSubsections}

## General Instructions

- If on \`main\`, create a new branch; otherwise work on the current branch.
- Run \`git\` commands one at a time to avoid \`index.lock\` conflicts.${languageInstruction}
- Investigate the root cause of an issue (including a test failure), e.g. via debug logs or screenshots, and fix it instead of working around it.
- Before raising a concern, a conditional ("if X, ..."), or a question to the user, settle its premise yourself from the code, documentation, issues, and primary sources, and cite that evidence. Decide what those cannot settle (e.g., between readings of the requester's intent, between designs, or whether to file an issue; not a fact the task needs, such as a contracted value) yourself by ${projectInformation.listItems ? 'the Project Information above and ' : ''}the request, without taking on work or permissions the task did not give you, and proceed: the requester reviews the decision afterwards, so state what you chose, the alternative you rejected, and how to reverse it in your final response and, when the decision shaped a PR's change, in a \`chosen\` line of its Requirements section.
- Use any tool available, including logged-in CLIs (e.g., \`railway\`, \`cf\`). Ask the user only when you cannot proceed on your own (e.g., a login is required), and always before a hard-to-reverse action the user did not explicitly request on a deployed environment's resources you did not create in the task (e.g., deleting data, variables, volumes, or services).
- After making changes, run locally only \`${packageManager} run verify\` (type checking and linting; up to 10 minutes) and the relevant tests (e.g., \`${packageManager} wb test test/unit/example.test.ts --grep 'case name'\`${workspaceOption}); leave the full suite (\`${packageManager} run verify-full\`; up to 1 hour) to the PR's CI, or run it locally if PR CI does not. Fix errors your change caused, including CI failures, until they pass; report a failure that also occurs on the base branch or comes from infrastructure, with its evidence, instead of working around it.
  - Wait for a command to finish without restarting it, by completion notification or the longest permitted wait; no output does not mean it has stopped. If its output is not enough, read the log file it names before rerunning. If the environment kills long-running commands, run them detached with a saved log and exit status.
  - \`verify\` prints \`code-gauge\` violations without failing; follow the handling instructions printed after them.
- Once verified, commit and push to the current branch, and create a PR via \`gh\` if none exists for the branch, unless the user asked only for an investigation, an experiment, or a local change. Use Conventional Commits and create new commits instead of amending.${coAuthorInstruction}
${GENERATED_TEMPLATE_PULL_REQUEST_BODY_RULES}
${GENERATED_TEMPLATE_ISSUE_RULES}
- In explanatory text (commit messages, PR bodies, documentation, code comments, etc.) other than the PR body's Requirements section, the front matter of \`README.md\`, and files that record history by design (e.g., a changelog), describe only the current implementation: name only identifiers, features, and concepts you confirm exist in the final diff or the current codebase, and mention a past state only where needed to understand the current design or when explicitly asked. Delete or rewrite such text that no longer matches, even in files you are not otherwise changing.
- Use heredoc for multi-line command input (e.g., \`git commit -F -\`, \`gh pr create --body-file -\`).
- Put temporary files in \`.tmp\`; use \`/tmp\` only for files that must live outside the repo.
- Before finishing, without asking, delete every temporary file, backup, and external resource (e.g., databases, deployed Workers, branches) you created for experiments or verification, after recording findings worth keeping in your final response or a file you keep. Keep one only when a next step the user requested needs it or it holds the only copy of pre-task data the task was not meant to discard (e.g., a backup a tool kept because restoring it conflicted), and then state in your final response why and the command that deletes it.
- \`AGENTS.md\` and \`.gemini/styleguide.md\` are generated by \`wbfy\`: edit agent instructions only in \`AGENTS_EXTRA.md\`, and the following only in the YAML front matter of \`README.md\`, from what the project's owners have stated, never inferred from the code: \`purpose\` (text: whose situation the project exists to change, and how), \`goals\` (list: the conditions under which the purpose is realized, highest priority first), \`nonGoals\` (list: what is deliberately left out), and \`milestones\` (list: the checkpoints on the way to the goals, each a capability to ship or a business result to reach that can be decided as reached or not, as a target without its current value, in the order to reach them; delete one once it is reached). Each list holds at most five items. When the repository ships several products with directions of their own, \`products\` maps each product's name to these keys for that product alone, with the same limits.${rootConfig.isPublicRepo ? ' This repository is public: write there only what may be public.' : ''}${generateStackInstructions(rootConfig, packageManager)}

${codingStyle}
`
    .replaceAll(/\.\n\n+-/g, '.\n-')
    .replaceAll(/\n{3,}/g, '\n\n')
    .trim();

  const hasNewSection = extraContent?.trim().startsWith('#');
  const normalizedExtraContent = extraContent
    ? hasNewSection
      ? '\n\n' + extraContent.trim()
      : '\n' + extraContent
    : '';
  return baseContent + normalizedExtraContent;
}

/** The size of the root's `AGENTS.md` on disk, 0 when it is absent. */
export function readAgentsMdBytes(rootDirPath: string): Promise<number> {
  return readFileSize(path.resolve(rootDirPath, 'AGENTS.md'));
}

async function readFileSize(filePath: string): Promise<number> {
  const stats = await fs.promises.stat(filePath).catch(() => {});
  return stats?.size ?? 0;
}

export function readAgentsExtraContent(rootDirPath: string): Promise<string | undefined> {
  return fsUtil.readFileConfinedIfExists(path.resolve(rootDirPath, 'AGENTS_EXTRA.md'));
}

function renderProjectInformation(direction: ProjectDirection): {
  listItems: string;
  reference: string;
  productSubsections: string;
} {
  const repositoryDirection = renderDirection(direction, 'project');
  const productSubsections = renderProducts(direction.products);
  if (!productSubsections) {
    return {
      listItems: repositoryDirection,
      reference: repositoryDirection ? 'the Project Information above and ' : '',
      productSubsections,
    };
  }
  const repositoryWide = repositoryDirection
    ? `, together with the direction above, which applies to the whole repository${direction.goals?.length ? " and whose goals outweigh the product's" : ''}`
    : '';
  return {
    listItems: `${repositoryDirection}\n- Products: this repository ships the products in the subsections below, each with its own direction; for a task that concerns a product, follow its subsection${repositoryWide}.`,
    reference: 'the Project Information in this section, its product subsections included, and ',
    productSubsections,
  };
}

function renderProducts(products: ProjectDirection['products']): string {
  return Object.entries(products ?? {})
    .map(([name, product]) => {
      const rendered = product ? renderDirection(product, 'product') : '';
      return rendered ? `\n\n### Product \`${name}\`\n${rendered}` : '';
    })
    .join('');
}

function renderDirection(
  { purpose, goals, nonGoals, milestones }: ProductDirection,
  subject: 'project' | 'product'
): string {
  const renderedGoals = goals?.length
    ? `\n- Goals (an earlier goal outweighs a later one when choosing between alternatives; goals never widen what a task requests):\n${goals.map((goal) => `  - ${toSingleLine(goal)}`).join('\n')}`
    : '';
  // Non-goals and milestones stay in README.md, which an agent reads only when they bear on its task.
  const otherLists = [nonGoals?.length ? 'non-goals' : '', milestones?.length ? 'milestones' : '']
    .filter(Boolean)
    .join(' and ');
  const otherListsPointer = otherLists
    ? `\n- The front matter of \`README.md\` also lists ${subject === 'product' ? "this product's " : ''}${otherLists}: read them before deciding what is in scope and before writing about what the ${subject} does or has achieved.${milestones?.length ? ' Milestones are not yet reached: never present one as an existing feature or an achieved result (e.g., in announcements), and implement one only when a task requests it.' : ''}`
    : '';
  return `${purpose ? `\n- Purpose: ${toSingleLine(purpose)}` : ''}${renderedGoals}${otherListsPointer}`;
}

function toSingleLine(text: string): string {
  return text.replaceAll(/\s*\n\s*/g, ' ');
}

function generateStackInstructions(rootConfig: PackageConfig, packageManager: string): string {
  const fnoxInstruction = fs.existsSync(path.resolve(rootConfig.dirPath, 'fnox.toml'))
    ? isWillBoosterFamilyRepo(rootConfig)
      ? '\n- Environment variables and secrets live in `fnox.toml`; never create `.env`, `.env.*`, or `.dev.vars` files.'
      : `\n- Environment variables and secrets live in \`fnox.toml\` (mise + fnox); never create \`.env\`, \`.env.*\`, or \`.dev.vars\` files. Run commands through \`${packageManager} wb ...\`, which loads fnox itself, or through \`fnox run -P <profile> -- <command>\` only when they never run wb, even through a script. Profile secrets load only when a profile is selected: mode-aware wb commands (e.g. \`wb start\`, \`wb test\`) and \`wb dotenv\` select it themselves (\`wb dotenv\` uses \`WB_ENV\`, else \`FNOX_PROFILE\`, else \`NODE_ENV\`, else the development profile; \`WB_ENV\` accepts only \`development\`/\`test\`/\`staging\`/\`production\`, so use \`FNOX_PROFILE\` for any other profile). To access a deployed environment, prefer the credentials its fnox profile holds over a logged-in CLI.`
    : '';
  // mise owns the pinned tool versions, so a version mismatch is fixed by editing mise.toml — not
  // by installing a different version globally, which the next `mise install` silently overrides.
  const miseInstruction =
    !isWillBoosterFamilyRepo(rootConfig) && fs.existsSync(path.resolve(rootConfig.dirPath, 'mise.toml'))
      ? '\n- Tool versions (e.g., node) are pinned in `mise.toml`; run `mise install` after changing it and never install those tools globally instead.'
      : '';
  // Isolated installs are the org standard (wbfy generates no other linker) and the most
  // agent-hostile part of the stack: a package that is only reachable because a dependency hoisted
  // it no longer resolves, and the reflex fix (switching the linker back) silently reintroduces
  // the phantom dependencies the layout exists to catch.
  const isolatedInstallInstruction = isWillBoosterFamilyRepo(rootConfig)
    ? ''
    : `\n- \`bunfig.toml\` uses Bun's isolated linker, so only declared dependencies resolve. If an import fails to resolve, declare that package in the \`package.json\` that imports it; never switch \`linker\` to \`hoisted\` or add to \`publicHoistPattern\` to work around it.`;
  const railwayInstruction = !rootConfig.isRailway
    ? ''
    : fs.existsSync(path.resolve(rootConfig.dirPath, '.railway', 'railway.ts'))
      ? "\n- `.railway/railway.ts` holds the Railway project ID, the service per environment, the service configuration, and the variables Railway supplies (e.g. a linked database's `DATABASE_URL`, which the deployed fnox profile must not export); every other secret and application-read value stays in `fnox.toml`. `wb deploy` applies it and deploys, and `wb deploy --dry-run` only checks the plan."
      : '\n- Railway project information is in the deploy workflows under `.github/workflows`.';
  // Mirrors the runner policy in workflowRunnerPolicy.ts, which exempts only cheerlings' Windows build.
  const runnerException =
    rootConfig.repository?.toLowerCase() === 'github:willbooster/cheerlings'
      ? ' The sole approved exception is the Windows desktop build.'
      : '';
  const runnerInstruction =
    rootConfig.isWillBoosterRepo && rootConfig.isRepoVisibilityKnown && !rootConfig.isPublicRepo
      ? `\n- This repository uses self-hosted CI runners. Keep OS/size constraints in an explicit self-hosted label array; fix missing runner capabilities instead of switching to GitHub-hosted runners.${runnerException}`
      : '';
  return `${miseInstruction}${isolatedInstallInstruction}${fnoxInstruction}${railwayInstruction}${runnerInstruction}`;
}

/**
 * Whether the repository's owner is one the environment and tool-version guideline skill covers
 * (its description names these owners), so `AGENTS.md` can leave those rules to the skill. An
 * unknown owner keeps them inline.
 */
function isWillBoosterFamilyRepo(rootConfig: PackageConfig): boolean {
  const owner = rootConfig.repoAuthor;
  return !!owner && (!!findWillBoosterOrganization(owner) || /^(?:willbooster|exkazuu)/iu.test(owner));
}

/**
 * The language a repository is written in: Japanese only in a confirmed-private repository of
 * the WillBooster organizations, where it still applies only to issues, PR bodies, review comments,
 * and documentation for people. An unknown visibility (offline run, failed lookup) yields English so
 * that a Japanese default is never written into a public repository.
 */
export function getDefaultProseLanguage(rootConfig: PackageConfig): 'English' | 'Japanese' {
  return rootConfig.isWillBoosterRepo && rootConfig.isRepoVisibilityKnown && !rootConfig.isPublicRepo
    ? 'Japanese'
    : 'English';
}

export function getWillBoosterCoAuthorTrailer(agentName: string): string {
  return `Co-authored-by: WillBooster (${agentName}) <agent@willbooster.com>`;
}

/** Whether the React Compiler compiles all of the project's React code once wbfy has run. */
export async function usesReactCompiler(allConfigs: PackageConfig[]): Promise<boolean> {
  // fixers/nextConfig.ts enables it in every Next.js package outside vinext.
  if (allConfigs.some((c) => c.depending.next && !c.depending.vinext)) return true;
  const vinextConfigs = allConfigs.filter((c) => c.depending.vinext);
  if (vinextConfigs.length === 0) return false;
  // Components in a package that another tool builds (e.g. a library built with tsc next to a vinext fixture) stay uncompiled.
  if (allConfigs.some((c) => !c.depending.vinext && containsComponents(c))) return false;
  // fixViteConfig respects an opt-out such as `vinext({ react: false })`.
  const enabled = await Promise.all(vinextConfigs.map((c) => enablesViteReactCompiler(c)));
  return enabled.every(Boolean);
}

function containsComponents(config: PackageConfig): boolean {
  return fg.globSync('{app,src}/**/*.{jsx,tsx}', { cwd: config.dirPath }).length > 0;
}

function generateAgentCodingStyle(rootConfig: PackageConfig, allConfigs: PackageConfig[]): string {
  // Tauri desktop apps ship Windows builds, and the boundary between app code and shared code is
  // too fuzzy to scope the macOS/Linux-only rule per package, so such repositories target all
  // three OSes instead.
  const hasDesktopApp = allConfigs.some((c) => c.depending.tauri || c.doesContainTauriConfigInPackages);
  // A public repository with no `@willbooster/` package is OSS for the general public, whose users
  // may run Windows, so no OS restriction applies there. An unknown visibility collapses to
  // isPublicRepo=false and therefore keeps the restrictive default.
  const isGeneralPublicOss =
    rootConfig.isPublicRepo && allConfigs.every((c) => !c.packageJson?.name?.startsWith('@willbooster/'));
  // Only public repositories publish packages to the public npm registry, whose users read the
  // JSDoc without the source; private repositories are read only by agents that have the source.
  const npmApiException = rootConfig.isPublicRepo
    ? ' Exception: the exported API of a package published to npm may carry JSDoc describing what it does and how to call it, because its users read it without the source.'
    : '';
  const commentInstruction = `- Comments and JSDoc: every reader has the source, so write one only when a plausible edit would break something without that knowledge and no type check, lint rule, or test would catch it; first encode the knowledge in code (a name, a type, an \`assert\`, a test) and comment only what cannot be encoded: an odd-looking workaround, a dependency on a fact outside the repository, or a rejected alternative and why. Put a contract of the declared symbol in JSDoc and line-specific knowledge in an inline comment. Delete comments that fail this test in files you touch.${npmApiException}`;
  const osCompatibilityInstruction = isGeneralPublicOss
    ? ''
    : hasDesktopApp
      ? '- Ensure compatibility with Windows, macOS, and Linux.'
      : '- Ensure compatibility only with macOS and Linux; do not include Windows-specific code.';
  // Keep top-down ordering guidance function-only because classes are not hoisted and can fail when inheritance or top-level instantiation depends on declaration order.
  return `
## Coding Style

- Use camelCase file names for JavaScript/TypeScript (PascalCase for React components).
- In code your change touches, eliminate redundancy without changing behavior.
- Place calling functions above the functions they call (top-down order), including functions assigned to a const unless referenced during module evaluation; place other variable and type declarations above their usage.
${commentInstruction}
- Never explain how WillBooster's in-house tools (e.g., \`wb\`, \`wbfy\`) work in code comments or documents outside the tool's own package, except in instructions for AI agents (e.g., do not note that \`PORT\` is unset because \`wb\` picks a free port).
- If lint errors or warnings cannot be fixed, use ignore comments with reasons (e.g., \`// oxlint-disable-next-line <rule> -- <reason>\`).
- Prefer \`undefined\` over \`null\` unless required by APIs or libraries.
- Validate JavaScript objects (e.g., parsed JSON, API responses) with \`zod\` whenever possible instead of hand-written checks or type assertions.
- Read structured text (e.g., JSON, YAML, TOML, Markdown, HTML, shell scripts) with a built-in or well-established parser, never with regular expressions or character scanning over its syntax; to edit it while keeping comments and formatting, locate the affected nodes or insertion points with a parser that reports source ranges (or use its editing API) and patch only that text.
${
  allConfigs.some((c) => c.depending.willboosterSharedLib)
    ? `- Before writing a general-purpose helper (e.g., concurrency limiting, memoization, retries, timeouts, text processing), check the exports of the \`@willbooster/shared-lib*\` packages this project depends on and use a fitting one instead.`
    : ''
}
- Build prompts as a single template literal instead of \`join()\` on a pre-computable array of strings.
- Assume all environment variables are defined; if validation is needed, \`assert\` them at startup to fail fast.
- Assume local tools such as \`git\`, \`gh\`, and \`ghq\` are installed and authenticated.
${osCompatibilityInstruction}
`
    .replaceAll(/\.\n\n+-/g, '.\n-')
    .replaceAll(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * The coding standards of the Gemini style guide: those of `AGENTS.md` plus the React and
 * server-runtime rules, which agents read in the guideline skills but its reviewer, which loads no
 * skill, can read only here.
 */
export function generateReviewerCodingStyle(
  rootConfig: PackageConfig,
  allConfigs: PackageConfig[],
  isReactCompilerEnabled: boolean
): string {
  const stackCodingStyle = generateStackCodingStyle(allConfigs, isReactCompilerEnabled);
  return `${generateAgentCodingStyle(rootConfig, allConfigs)}${stackCodingStyle && `\n${stackCodingStyle}`}`;
}

function generateStackCodingStyle(allConfigs: PackageConfig[], isReactCompilerEnabled: boolean): string {
  const serverInstanceInstruction = generateServerInstanceInstruction(allConfigs);
  return `
${
  allConfigs.some((c) => c.depending.genI18nTs)
    ? `- Register string literals for React components in the \`i18n\` resource files (e.g., \`i18n/ja-JP.json\`) and reference them via the \`i18n\` utility (e.g., \`i18n.pages.home.title()\` for \`{ "pages": { "home": { "title": "My App" } } }\`).`
    : ''
}

${
  allConfigs.some((c) => c.depending.react || c.depending.next || c.depending.vinext)
    ? `- Prefer lambda over \`function\` for React components, e.g., \`const Button: React.FC = () => {\`.
- Use \`useImmer\` instead of \`useState\` for arrays and objects in code you write or change, declaring \`use-immer\` in the importing \`package.json\` if missing; for a \`Map\` or \`Set\`, also declare \`immer\` and call its \`enableMapSet()\`.
- Use \`autoFocus\` only on the first field of a form or dialog whose main purpose is text entry.`
    : ''
}
${
  isReactCompilerEnabled
    ? `
- This project uses the React Compiler, so \`useCallback\` and \`useMemo\` are unnecessary for performance.
`
    : ''
}
${serverInstanceInstruction}
`
    .replaceAll(/\.\n\n+-/g, '.\n-')
    .replaceAll(/\n{3,}/g, '\n\n')
    .trim();
}

function generateServerInstanceInstruction(allConfigs: PackageConfig[]): string {
  // Cloudflare Workers execute across many ephemeral isolates and two requests are not guaranteed
  // to hit the same instance, so the single-instance simplification silently loses state there —
  // but Workers deliberately reuse execution contexts, so best-effort isolate-local caches stay
  // legitimate (https://developers.cloudflare.com/workers/reference/how-workers-works/). The
  // signals are correlated PER PACKAGE: a monorepo can host a single-instance server app next to
  // an unrelated Worker, and neither may override the other's rule. A Worker configuration file is
  // the accurate Workers signal (isCloudflare also matches a mere wrangler mention in a script or
  // workflow).
  const hasWorkersApp = allConfigs.some((c) => c.doesContainCloudflareConfig);
  const hasSingleInstanceServerApp = allConfigs.some(
    (c) => (c.depending.next || c.depending.vinext) && !c.doesContainCloudflareConfig
  );
  const workersInstruction =
    '- Cloudflare Workers run across many ephemeral isolates, so two requests may hit different instances: never let correctness depend on module-level mutable state; persist authoritative shared state in bindings (D1, KV, R2, Durable Objects). Best-effort isolate-local caches of non-request-scoped data are fine.';
  if (!hasWorkersApp)
    return hasSingleInstanceServerApp
      ? '- Assume a single server instance, but never keep durable data only in memory.'
      : '';
  return hasSingleInstanceServerApp
    ? `${workersInstruction} This applies to all code running on Cloudflare Workers (the packages with a \`cloudflare.config.ts\` and any workspace package they import); assume a single server instance for the other server apps, but never keep durable data only in memory.`
    : workersInstruction;
}
