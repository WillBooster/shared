## Project Information

- Name: `willbooster-shared`
- Package Manager: bun
- Purpose: People and AI agents work on any WillBooster repository without learning it first, because every repository follows the same conventions, runs the same commands, and shares the same code.
- Goals (an earlier goal outweighs a later one when choosing between alternatives; goals never widen what a task requests):
  - An AI agent develops, verifies, and releases in any WillBooster repository without repository-specific guidance from a person.
  - Every repository stays on the organization's current conventions without anyone configuring it by hand.
  - The same command does the same job in every repository, whatever its framework or deploy target.
  - Code that two or more WillBooster projects need exists once.
- The front matter of `README.md` also lists non-goals: read them before deciding what is in scope and before writing about what the project does or has achieved.
- This codebase is yours: how it's built is your call, and you'll keep building on it; what it's for is set by the Project Information above and the requester.

## General Instructions

- If on `main`, create a new branch; otherwise work on the current branch.
- Run `git` commands one at a time to avoid `index.lock` conflicts.
- Write every artifact in English, except text whose language is part of what the code handles (e.g., UI strings, test inputs).
- Write a test only when explicitly requested, or when a behavior is likely to regress, its breakage would harm data integrity, security, billing, or what the project exists to do (as the `README.md` front matter's `purpose` and `goals` state, when present), and no existing automatic check (type checking, linting, an existing test or CI check) would catch the breakage. Never add a test that merely restates a mapping from conditions to constant outputs (it fails only on intentional edits), that asserts appearance (screenshot comparisons, styles, classes, layout, decorative wording), which changes with every redesign, or that only confirms an external fact (a library's behavior, whether a version fixes an issue); verify those once manually. When an existing test you touch or see fail is one of these, delete it, or only its offending assertions, instead of updating it.
- Test externally observable behavior (e.g., emitted files, CLI output, content users read or operate on screen) at the system boundary, not implementation details: do not mirror production logic, assert that a branch is taken, or feed hand-assembled internal objects to internal functions.
- Prefer actual API calls over mocks, unless actual calls are impractical, have unintended side effects, or mocks are explicitly requested.
- Ensure tests are idempotent and independent (e.g., reset persistent data) so they can run repeatedly or in parallel.
- Avoid fixed waits in E2E tests; wait for conditions instead.
- Investigate the root cause of an issue (including a test failure), e.g. via debug logs or screenshots, and fix it instead of working around it.
- Before raising a concern, a conditional ("if X, ..."), or a question to the user, settle its premise yourself from the code, documentation, issues, and primary sources, and cite that evidence. Decide what those cannot settle (e.g., between readings of the requester's intent, between designs, or whether to file an issue; not a fact the task needs, such as a contracted value) yourself by the Project Information above and the request, without taking on work or permissions the task did not give you, and proceed: the requester reviews the decision afterwards, so state what you chose, the alternative you rejected, and how to reverse it in your final response and, when the decision shaped a PR's change, in a `chosen` line of its Requirements section.
- Use any tool available, including logged-in CLIs (e.g., `railway`, `cf`). Ask the user only when you cannot proceed on your own (e.g., a login is required), and always before a hard-to-reverse action the user did not explicitly request on a deployed environment's resources you did not create in the task (e.g., deleting data, variables, volumes, or services).
- After making changes, run locally only `bun run verify` (type checking and linting; up to 10 minutes) and the relevant tests (e.g., `bun wb test test/unit/example.test.ts --grep 'case name'`; `-w packages/example` for a workspace); leave the full suite (`bun run verify-full`; up to 1 hour) to the PR's CI, or run it locally if PR CI does not. Fix errors your change caused, including CI failures, until they pass; report a failure that also occurs on the base branch or comes from infrastructure, with its evidence, instead of working around it.
  - Wait for a command to finish without restarting it, by completion notification or the longest permitted wait; no output does not mean it has stopped. If its output is not enough, read the log file it names before rerunning. If the environment kills long-running commands, run them detached with a saved log and exit status.
  - `verify` prints `code-gauge` violations without failing; follow the handling instructions printed after them.
- Once verified, commit and push to the current branch, and create a PR via `gh` if none exists for the branch, unless the user asked only for an investigation, an experiment, or a local change. Use Conventional Commits and create new commits instead of amending. End the commit message with a blank line followed by `Co-authored-by: WillBooster (AGENT_NAME) <agent@willbooster.com>`, replacing only `AGENT_NAME` with your agent name (e.g., `Claude Code`), the only AI attribution to add.
- Base every PR body, also when updating one, on `.github/pull_request_template.md`, even when a skill or workflow supplies its own skeleton: keep the template's headings in order and follow its comments.
- Base each issue on the closest template under `.github/ISSUE_TEMPLATE/` (none for a question or note that fits no template) and follow its comments.
- In explanatory text (commit messages, PR bodies, documentation, code comments, etc.) other than the PR body's Requirements section, the front matter of `README.md`, and files that record history by design (e.g., a changelog), describe only the current implementation: name only identifiers, features, and concepts you confirm exist in the final diff or the current codebase, and mention a past state only where needed to understand the current design or when explicitly asked. Delete or rewrite such text that no longer matches, even in files you are not otherwise changing.
- Use heredoc for multi-line command input (e.g., `git commit -F -`, `gh pr create --body-file -`).
- Put temporary files in `.tmp`; use `/tmp` only for files that must live outside the repo.
- Before finishing, without asking, delete every temporary file, backup, and external resource (e.g., databases, deployed Workers, branches) you created for experiments or verification, after recording findings worth keeping in your final response or a file you keep. Keep one only when a next step the user requested needs it or it holds the only copy of pre-task data the task was not meant to discard (e.g., a backup a tool kept because restoring it conflicted), and then state in your final response why and the command that deletes it.
- `AGENTS.md` and `.gemini/styleguide.md` are generated by `wbfy`: edit agent instructions only in `AGENTS_EXTRA.md`, and the project's purpose, goals, non-goals, and milestones only in the front matter of `README.md`, following the comment at its top.
- Tool versions (e.g., node) are pinned in `mise.toml`; run `mise install` after changing it and never install those tools globally instead.
- `bunfig.toml` uses Bun's isolated linker, so only declared dependencies resolve. If an import fails to resolve, declare that package in the `package.json` that imports it; never switch `linker` to `hoisted` or add to `publicHoistPattern` to work around it.

## Coding Style

- Use camelCase file names for JavaScript/TypeScript (PascalCase for React components).
- In code your change touches, eliminate redundancy without changing behavior.
- Place calling functions above the functions they call (top-down order), including functions assigned to a const unless referenced during module evaluation; place other variable and type declarations above their usage.
- Comments and JSDoc: every reader has the source, so write one only when a plausible edit would break something without that knowledge and no type check, lint rule, or test would catch it; first encode the knowledge in code (a name, a type, an `assert`, a test) and comment only what cannot be encoded: an odd-looking workaround, a dependency on a fact outside the repository, or a rejected alternative and why. Put a contract of the declared symbol in JSDoc and line-specific knowledge in an inline comment. Delete comments that fail this test in files you touch. Exception: the exported API of a package published to npm may carry JSDoc describing what it does and how to call it, because its users read it without the source.
- Never explain how WillBooster's in-house tools (e.g., `wb`, `wbfy`) work in code comments or documents outside the tool's own package, except in instructions for AI agents (e.g., do not note that `PORT` is unset because `wb` picks a free port).
- If lint errors or warnings cannot be fixed, use ignore comments with reasons (e.g., `// oxlint-disable-next-line <rule> -- <reason>`).
- Prefer `undefined` over `null` unless required by APIs or libraries.
- Validate JavaScript objects (e.g., parsed JSON, API responses) with `zod` whenever possible instead of hand-written checks or type assertions.
- Read structured text (e.g., JSON, YAML, TOML, Markdown, HTML, shell scripts) with a built-in or well-established parser, never with regular expressions or character scanning over its syntax; to edit it while keeping comments and formatting, locate the affected nodes or insertion points with a parser that reports source ranges (or use its editing API) and patch only that text.
- Before writing a general-purpose helper (e.g., concurrency limiting, memoization, retries, timeouts, text processing), check the exports of the `@willbooster/shared-lib*` packages this project depends on and use a fitting one instead.
- Build prompts as a single template literal instead of `join()` on a pre-computable array of strings.
- Assume all environment variables are defined; if validation is needed, `assert` them at startup to fail fast.
- Assume local tools such as `git`, `gh`, and `ghq` are installed and authenticated.
- Ensure compatibility only with macOS and Linux; do not include Windows-specific code.
- Use `project.env` instead of `process.env` in the `wb` package.
- `wbfy` targets repositories of the WillBooster organizations (`WILLBOOSTER_ORGANIZATIONS` in `@willbooster/shared-lib`); others are best-effort.
- Simplify implementation to the extreme:
  - Whenever a problem can be solved either by code or by an operational rule (a constraint on developers or target repositories), choose the rule.
  - Handle an edge case only after confirming it actually occurs on real machines or in repositories of the WillBooster organizations (e.g., a symlinked `.npmrc`); otherwise omit the code. This confirmation is not required for security, data-loss, or secret-leak cases.
- `wbfy` re-configures its own previous output: support exactly one canonical format per file, and on deviating input, fail fast, overwrite with canonical output, or skip it with a warning — never partially accommodate it. Never add fallback, auto-detection, compatibility, or migration code for hand-written, legacy, or third-party files; fix such files manually in the target repository instead.
- `docs/expected-repository-rules.md` lists the rules `wbfy` and `wb` expect of target repositories; update it in the same change when adding or relying on a new expectation.
- Never declare another workspace package in `packages/wb/package.json`: every shared package declares `@willbooster/wb`, and `multi-semantic-release` aborts the whole release on the resulting cycle. `wb`'s imports of them resolve through the root workspace, as its `@willbooster/shared-lib-node` ones always have.
- A package whose `src` or `bin` imports another workspace's sources (`@willbooster/<name>/src`, which its build bundles) needs a `release.config.mjs` like `packages/wb`'s: `multi-semantic-release` releases a package only for commits under its own directory, and that config adds the bundled sources' commits.
