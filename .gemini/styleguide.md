Review in English based on the following coding standards.

## Coding Style

- Use camelCase file names for JavaScript/TypeScript (PascalCase for React components).
- In code your change touches, eliminate redundancy without changing behavior.
- Design modules and directories with high cohesion and low coupling; split large modules when needed.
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
