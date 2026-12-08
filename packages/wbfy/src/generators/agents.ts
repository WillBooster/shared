import fs from 'node:fs';
import path from 'node:path';

import {
  GENERATED_TEMPLATE_ISSUE_RULES,
  GENERATED_TEMPLATE_PULL_REQUEST_BODY_RULES,
  TEST_WRITING_RULES,
} from '@willbooster/shared-lib/src';
import fg from 'fast-glob';

import { enablesViteReactCompiler } from '../fixers/viteConfig.js';
import { logger } from '../logger.js';
import type { PackageConfig } from '../packageConfig.js';
import { generatesCfWorkerTypes } from '../packageConfig.js';
import type { ProjectDirection } from '../projectDirection.js';
import { readProjectDirection } from '../projectDirection.js';
import { runAllWithConcurrencyLimit } from '../utils/concurrencyLimit.js';
import { fsUtil } from '../utils/fsUtil.js';
import { hasCloudflareDeployWorkflow, invokesWbDeploy } from './workflow.js';

interface DeployFacts {
  ownsCloudflareConfig: boolean;
  ownsGeneratedCfWorkerTypes: boolean;
  usesWbDeploy: boolean;
}

export const LANGUAGE_BOUND_TEXT_EXCEPTION =
  'except text whose language is part of what the code handles (e.g., UI strings, test inputs)';

export async function generateAgentInstructions(rootConfig: PackageConfig, allConfigs: PackageConfig[]): Promise<void> {
  return logger.functionIgnoringException('generateAgentInstructions', async () => {
    if (!rootConfig.isRoot) return;

    const extraContent = await readAgentsExtraContent(rootConfig.dirPath);
    const ownsCloudflareConfig = allConfigs.some((config) => config.doesContainCloudflareConfig);
    const usesWbDeploy = ownsCloudflareConfig && (await hasWbDeployScript(allConfigs));
    // Only claim the types are generated where they actually are: telling an agent to run
    // `wb gen-code` where nothing is generated would send it after a file that never appears.
    const deployFacts = {
      ownsCloudflareConfig,
      ownsGeneratedCfWorkerTypes: allConfigs.some((config) => generatesCfWorkerTypes(config)),
      usesWbDeploy,
    };
    const codingStyle = generateAgentCodingStyle(rootConfig, allConfigs, await usesReactCompiler(allConfigs));

    const agentsMdPath = path.resolve(rootConfig.dirPath, 'AGENTS.md');
    const agentsMdContent = generateAgentInstruction(
      rootConfig,
      allConfigs,
      deployFacts,
      codingStyle,
      await readProjectDirection(rootConfig.dirPath),
      extraContent
    );
    // Cursor reads AGENTS.md itself, and its CLI applies it alongside `.cursor/rules`, so the
    // former copy in `.cursor/rules/general.mdc` only duplicated these instructions.
    await runAllWithConcurrencyLimit([
      () => fsUtil.generateFile(agentsMdPath, agentsMdContent),
      () => fsUtil.removeConfined(path.resolve(rootConfig.dirPath, 'CLAUDE.md')),
      () => fsUtil.removeConfined(path.resolve(rootConfig.dirPath, 'GEMINI.md')),
      () => fsUtil.removeConfined(path.resolve(rootConfig.dirPath, '.cursor/rules/general.mdc')),
    ]);
  });
}

async function hasWbDeployScript(allConfigs: PackageConfig[]): Promise<boolean> {
  for (const config of allConfigs) {
    const scripts = config.packageJson?.scripts ?? {};
    const deployScript = scripts['deploy'];
    if (typeof deployScript === 'string' && (await invokesWbDeploy(deployScript, new Set(Object.keys(scripts))))) {
      return true;
    }
  }
  return false;
}

const agentsExtraContentCache = new Map<string, string | undefined>();

/**
 * Reads the root's user-authored AGENTS_EXTRA.md once per process: wbfy never rewrites the file,
 * and both the agent-instruction and Gemini generators need its content. Caching the resolved
 * value (not the Promise) is race-free because the two callers run sequentially in index.ts.
 */
export async function readAgentsExtraContent(rootDirPath: string): Promise<string | undefined> {
  const agentsExtraPath = path.resolve(rootDirPath, 'AGENTS_EXTRA.md');
  if (!agentsExtraContentCache.has(agentsExtraPath)) {
    agentsExtraContentCache.set(agentsExtraPath, await fsUtil.readFileIfExists(agentsExtraPath));
  }
  return agentsExtraContentCache.get(agentsExtraPath);
}

function generateAgentInstruction(
  rootConfig: PackageConfig,
  allConfigs: PackageConfig[],
  deployFacts: DeployFacts,
  codingStyle: string,
  direction: ProjectDirection,
  extraContent?: string
): string {
  const packageManager = 'bun';
  const description = rootConfig.packageJson?.description;
  const renderedDirection = renderProjectDirection(direction);
  const publicDirectionInstruction = rootConfig.isPublicRepo
    ? ' This repository is public: write there only what may be public.'
    : '';
  const goalsInstruction = direction.goals?.length
    ? '\n- Use `Goals` under Project Information to choose between alternatives, an earlier goal outweighing a later one; they never widen what a task requests.'
    : '';
  const milestonesInstruction = direction.milestones?.length
    ? '\n- `Milestones` under Project Information are not yet reached: never present one as an existing feature or an achieved result (e.g., in announcements), implement one only when a task requests it, and delete it from `README.md` once it is reached.'
    : '';
  const coAuthorInstruction = rootConfig.isWillBoosterRepo
    ? `\n  - End your commit message with a blank line followed by \`${getWillBoosterCoAuthorTrailer('AGENT_NAME')}\`, replacing only \`AGENT_NAME\` with your agent name (e.g., \`Claude Code\`), the only AI attribution to add.`
    : '';
  // wbfy generates the PR and issue templates in the same run, so the rules omit what those templates state.
  const prTemplateInstruction = `\n${GENERATED_TEMPLATE_PULL_REQUEST_BODY_RULES.replaceAll(/^/gm, '  ')}`;
  const languageInstruction =
    getDefaultProseLanguage(rootConfig) === 'Japanese'
      ? `\n- Unless instructed otherwise, write issues, PR bodies, review comments, and documentation for people (README, \`docs/\`) in Japanese, and every other artifact (including commit messages, PR titles, identifiers, code comments, JSDoc, and agent instructions) in English, ${LANGUAGE_BOUND_TEXT_EXCEPTION}.`
      : `\n- Write every artifact in English, ${LANGUAGE_BOUND_TEXT_EXCEPTION}.`;
  const workspaceOption = allConfigs.length > 1 ? '; use `-w packages/example` for a workspace' : '';
  const projectName = rootConfig.packageJson?.name || path.basename(path.resolve(rootConfig.dirPath));
  const baseContent = `
## Project Information

- Name: \`${projectName}\`${description ? `\n- Description: ${description}` : ''}
- Package Manager: ${packageManager}${renderedDirection}
- This codebase is yours: how it's built is your call, and you'll keep building on it; what it's for is set by ${renderedDirection ? 'the Project Information above and ' : ''}the requester.

## General Instructions

- If on \`main\`, create a new branch; otherwise work on the current branch.
- Run \`git\` commands one at a time to avoid \`index.lock\` conflicts.${languageInstruction}
${TEST_WRITING_RULES}
- When fixing issues (including test failures), investigate the root cause first (e.g., via debug logs or screenshots) and fix it instead of applying workarounds.
- Before raising a concern, a conditional ("if X, ..."), or a question to the user, settle its premise yourself from the code, documentation, issues, primary sources, and read-only queries of deployed environments, including those outside the current repository (e.g., other repositories via \`gh\`), and cite that evidence; a lookup that finds no match settles the premise as absent only when it read the source and covers the premise's whole scope (e.g., code search covers only default branches and returns no match for a repository you cannot read; see https://docs.github.com/en/search-github/github-code-search/about-github-code-search#limitations). Leave unsettled only premises no read-only lookup can settle (e.g., the requester's intent recorded nowhere you can read, denied access, or a needed write or experiment); ask the user about those, stating the lookups you ran and their results, or why none can settle the premise.
- Use any tool available in the development environment, including CLIs already logged in (e.g., \`railway\`, \`cf\`). Ask the user only when you cannot proceed on your own (e.g., a login is required), and always before a hard-to-reverse action the user did not explicitly request on a deployed environment's resources you did not create in the task (e.g., deleting data, variables, volumes, or services).
- After making changes, run locally only \`${packageManager} run verify\` (type checking and linting; up to 10 minutes) and the relevant tests; leave the full suite (\`${packageManager} run verify-full\`; up to 1 hour) to the PR's CI, or run it locally if PR CI does not. Fix errors your change caused, including CI failures, and re-run until they pass. Report a failure that also occurs on the base branch or comes from infrastructure, with its evidence, instead of working around it.
  - Run relevant tests with \`${packageManager} wb test test/unit/example.test.ts --grep 'case name'\` (omit \`--grep\` for the whole file${workspaceOption}). \`${packageManager} wb verify --full <test-path> --grep 'case name'\` combines verification with selected tests.
  - Wait for it to finish without restarting it: prefer completion notifications, otherwise the longest permitted wait; no output does not mean it has stopped. If the displayed excerpt is insufficient, read the indicated log file before rerunning. If the environment kills long-running commands, run them detached with a saved log and exit status.
  - \`verify\` prints \`code-gauge\` violations without failing; follow the handling instructions printed after them.
- Once verified, commit and push to the current branch, and create a PR via \`gh\` if none exists for the branch, unless the user asked only for an investigation, an experiment, or a local change.
  - Use the Conventional Commits format.${coAuthorInstruction}
  - Create new commits instead of amending.${prTemplateInstruction}
${GENERATED_TEMPLATE_ISSUE_RULES}
- In explanatory text (commit messages, PR bodies, documentation, code comments, etc.) other than the PR body's Requirements section, the front matter of \`README.md\`, and files that record history by design (e.g., a changelog), describe only the current implementation: name only identifiers, features, and concepts you confirm exist in the final diff or the current codebase, and mention a past state only where needed to understand the current design or when explicitly asked. Delete or rewrite such documentation and comments that no longer match the current implementation, even in files you are not otherwise changing.
- Use heredoc for multi-line command input (e.g., \`git commit -F -\`, \`gh pr create --body-file -\`).
- Put temporary files in \`.tmp\`; use \`/tmp\` only for files that must live outside the repo.
- Before finishing, without asking, delete every temporary file, backup, and external resource (e.g., databases, deployed Workers, branches) you created during the task for experiments or verification, after recording findings worth keeping in your final response or a file you keep. Keep an item only when a next step the user requested needs it or it holds the only copy of pre-task data the task was not meant to discard (e.g., a backup a tool kept because restoring it conflicted), and then state in your final response why and the command that deletes it.
- \`AGENTS.md\` and \`.gemini/styleguide.md\` are generated by \`wbfy\`; edit agent instructions only in \`AGENTS_EXTRA.md\`, and the following only in the YAML front matter of \`README.md\`, from what the project's owners have stated, never inferred from the code: \`purpose\` (text: whose situation the project exists to change, and how), \`goals\` (list: the conditions under which the purpose is realized, highest priority first), \`nonGoals\` (list: what is deliberately left out), and \`milestones\` (list: the checkpoints on the way to the goals, each a capability to ship or a business result to reach that can be decided as reached or not, as a target without its current value, in the order to reach them). Each list holds at most five items.${publicDirectionInstruction}${goalsInstruction}${milestonesInstruction}${generateStackInstructions(rootConfig, allConfigs, deployFacts, packageManager)}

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

function renderProjectDirection({ purpose, goals, nonGoals, milestones }: ProjectDirection): string {
  const lists = Object.entries({ Goals: goals, 'Non-goals': nonGoals, Milestones: milestones }).map(([label, items]) =>
    items?.length ? `\n- ${label}:\n${items.map((item) => `  - ${toSingleLine(item)}`).join('\n')}` : ''
  );
  return `${purpose ? `\n- Purpose: ${toSingleLine(purpose)}` : ''}${lists.join('')}`;
}

function toSingleLine(text: string): string {
  return text.replaceAll(/\s*\n\s*/g, ' ');
}

function generateStackInstructions(
  rootConfig: PackageConfig,
  allConfigs: PackageConfig[],
  deployFacts: DeployFacts,
  packageManager: string
): string {
  const fnoxInstruction = fs.existsSync(path.resolve(rootConfig.dirPath, 'fnox.toml'))
    ? `\n- Environment variables and secrets live in \`fnox.toml\` (mise + fnox); never create \`.env\`, \`.env.*\`, or \`.dev.vars\` files. Run commands through \`${packageManager} wb ...\`, which loads fnox itself, or through \`fnox run -P <profile> -- <command>\` only when they never run wb, even through a script. Profile secrets load only when a profile is selected: mode-aware wb commands (e.g. \`wb start\`, \`wb test\`) and \`wb dotenv\` select it themselves (\`wb dotenv\` uses \`WB_ENV\`, else \`FNOX_PROFILE\`, else \`NODE_ENV\`, else the development profile; \`WB_ENV\` accepts only \`development\`/\`test\`/\`staging\`/\`production\`, so use \`FNOX_PROFILE\` for any other profile). To access a deployed environment, prefer the credentials its fnox profile holds over a logged-in CLI.`
    : '';
  // mise owns the pinned tool versions, so a version mismatch is fixed by editing mise.toml — not
  // by installing a different version globally, which the next `mise install` silently overrides.
  const miseInstruction = fs.existsSync(path.resolve(rootConfig.dirPath, 'mise.toml'))
    ? '\n- Tool versions (e.g., node) are pinned in `mise.toml`; run `mise install` after changing it and never install those tools globally instead.'
    : '';
  // Isolated installs are the org standard (wbfy generates no other linker) and the most
  // agent-hostile part of the stack: a package that is only reachable because a dependency hoisted
  // it no longer resolves, and the reflex fix (switching the linker back) silently reintroduces
  // the phantom dependencies the layout exists to catch.
  const isolatedInstallInstruction = `\n- \`bunfig.toml\` uses Bun's isolated linker, so only declared dependencies resolve. If an import fails to resolve, declare that package in the \`package.json\` that imports it; never switch \`linker\` to \`hoisted\` or add to \`publicHoistPattern\` to work around it.`;
  const deployPlatformInstructions = generateDeployPlatformInstructions(rootConfig, deployFacts, packageManager);
  const playwrightTestServerInstruction = hasPlaywrightTestServer(allConfigs)
    ? `\n- Use \`${packageManager} wb start --mode test\` to launch a web server for debugging or testing.`
    : '';
  // Mirrors the runner policy in workflowRunnerPolicy.ts, which exempts only cheerlings' Windows build.
  const runnerException =
    rootConfig.repository?.toLowerCase() === 'github:willbooster/cheerlings'
      ? ' The sole approved exception is the Windows desktop build.'
      : '';
  const runnerInstruction =
    rootConfig.isWillBoosterRepo && rootConfig.isRepoVisibilityKnown && !rootConfig.isPublicRepo
      ? `\n- This repository uses self-hosted CI runners. Keep OS/size constraints in an explicit self-hosted label array; fix missing runner capabilities instead of switching to GitHub-hosted runners.${runnerException}`
      : '';
  return `${miseInstruction}${isolatedInstallInstruction}${fnoxInstruction}${deployPlatformInstructions}${playwrightTestServerInstruction}${runnerInstruction}`;
}

function generateDeployPlatformInstructions(
  rootConfig: PackageConfig,
  { ownsCloudflareConfig, ownsGeneratedCfWorkerTypes, usesWbDeploy }: DeployFacts,
  packageManager: string
): string {
  // Every clause states only a verified fact, reusing the workflow generator's own detectors: the
  // Worker clause needs an actual `cloudflare.config.ts` (isCloudflare also matches a mere mention
  // in a script or workflow), the workflow clause needs a live reusable-deploy caller
  // (YAML-parsed jobs.*.uses, not a raw-text/comment match), and the `wb deploy` clause needs a
  // deploy script whose command token is `wb … deploy`.
  const hasDeployWorkflow =
    ownsCloudflareConfig && hasCloudflareDeployWorkflow(path.resolve(rootConfig.dirPath, '.github/workflows'));
  // Independent facts stay separate sentences: the workflow's own deploy mechanism is not
  // inspected, so the wb-deploy clause must not claim the workflow invokes it.
  // Only structure wbfy verifies is stated here; how wb and cf behave at run time is left to
  // their own documentation, which cannot drift from them the way a copy here would.
  const cloudflareInstruction = ownsCloudflareConfig
    ? `\n- This project runs on Cloudflare Workers and uses the \`cf\` CLI, not \`wrangler\`: \`cloudflare.config.ts\` holds the Worker's configuration, including bindings.${hasDeployWorkflow ? ' The deploy workflows under `.github/workflows` perform deployments.' : ''}${usesWbDeploy ? ' The `deploy` package script runs `wb deploy`.' : ''} For how \`wb\` drives cf (modes, secrets, D1 migrations), read the "Cloudflare Workers" section of the README of \`@willbooster/wb\`.\n- \`.cloudflare/\` is gitignored and generated.${ownsGeneratedCfWorkerTypes ? ` The \`postinstall\` script regenerates the types under \`.cloudflare/types\` with \`${packageManager} wb gen-code\`; re-run it after changing \`cloudflare.config.ts\` instead of editing them by hand.` : ''}`
    : '';
  const railwayInstruction = !rootConfig.isRailway
    ? ''
    : fs.existsSync(path.resolve(rootConfig.dirPath, '.railway', 'railway.ts'))
      ? "\n- `.railway/railway.ts` holds the Railway project ID, the service per environment, the service configuration, and the variables Railway supplies (e.g. a linked database's `DATABASE_URL`, which the deployed fnox profile must not export); every other secret and application-read value stays in `fnox.toml`. `wb deploy` applies it and deploys, and `wb deploy --dry-run` only checks the plan."
      : '\n- Railway project information is in the deploy workflows under `.github/workflows`.';
  return cloudflareInstruction + railwayInstruction;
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

export function generateAgentCodingStyle(
  rootConfig: PackageConfig,
  allConfigs: PackageConfig[],
  isReactCompilerEnabled: boolean
): string {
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
  const serverInstanceInstruction = generateServerInstanceInstruction(allConfigs);
  // Keep top-down ordering guidance function-only because classes are not hoisted and can fail when inheritance or top-level instantiation depends on declaration order.
  return `
## Coding Style

- Use camelCase file names for JavaScript/TypeScript (PascalCase for React components).
- In code your change touches, eliminate redundancy without changing behavior.
- Design modules and directories with high cohesion and low coupling; split large modules when needed.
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

function hasPlaywrightTestServer(configs: PackageConfig[]): boolean {
  return configs.some((config) => config.depending.playwrightTest);
}
