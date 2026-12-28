---
purpose: Every WillBooster repository stays on the organization's current conventions without anyone configuring it by hand.
goals:
  - Applying `wbfy` to a repository leaves nothing to fix by hand.
  - Applying `wbfy` again changes nothing.
  - The agent instructions `wbfy` generates state everything an AI agent would not do as expected in the repository without being told, and nothing else.
nonGoals:
  - Supporting repositories outside the WillBooster organizations (WillBooster, WillBoosterLab, and reviewfixloop) beyond best effort.
  - Accepting hand-written, legacy, or third-party variants of the files `wbfy` generates.
  - Running on Windows.
---

# wbfy

[![Test](https://github.com/WillBooster/shared/actions/workflows/test.yml/badge.svg)](https://github.com/WillBooster/shared/actions/workflows/test.yml)
[![semantic-release](https://img.shields.io/badge/%20%20%F0%9F%93%A6%F0%9F%9A%80-semantic--release-e10079.svg)](https://github.com/semantic-release/semantic-release)

:books::rocket: A tool for applying WillBooster's conventional configurations to npm packages

## How to Use

Run with Bun >= 1.5.0 or Node.js >= 26 on macOS or Linux. mise must be on `PATH`. The target repository may still pin an older Bun: wbfy installs and activates the managed Node.js and Bun before dependency commands, then checks that the Bun CLI is at least 1.5.0. `bunx @willbooster/wbfy` uses its Bun entry point, including when the target repository still pins Node.js 24. To run the CLI with Node.js, invoke its `bin/wbfy.js` with `node`. After updating `mise.toml`, wbfy uses the pinned Node.js and Bun for dependency installation and cleanup.

`bunx @willbooster/wbfy` is the canonical package; `bunx wbfy` runs the same CLI through a wrapper that depends on the exact same version of `@willbooster/wbfy`. The wrapper is published only after npm makes that version installable, so it skips a version npm holds for over an hour, and `wbfy@latest` then stays on the previous release.

1. `bunx @willbooster/wbfy <project directory>`
2. `sh -c 'CODEX_HOME="${CODEX_HOME-}" exec bunx @willbooster/wbfy generate-user-agent-configs'` to overwrite your user-level agent instruction files (`~/.codex/AGENTS.md`, `~/.claude/CLAUDE.md`, `~/.gemini/GEMINI.md`) and status line scripts (`~/.claude/statusline-command.sh`, `~/.gemini/antigravity-cli/statusline-command.sh`, which require `jq`) with the organization's fixed content and merge the organization's settings (disabling Claude Code's commit/PR attribution, Antigravity CLI's telemetry, and Claude Code's and Gemini CLI's auto memory, configuring the Codex, Claude Code, and Antigravity CLI status lines, and registering `~/.agents/skills` for Antigravity CLI) into `~/.codex/config.toml` (or `$CODEX_HOME/config.toml` when set), `~/.claude/settings.json`, `~/.gemini/antigravity-cli/settings.json`, `~/.gemini/config/skills.json`, and `~/.gemini/settings.json`. It also appends a line to `~/.zshenv` that makes non-interactive zsh pass unmatched globs to the command unchanged, as bash does. The line has no effect where `ZDOTDIR` makes zsh read another directory's `.zshenv`

Use a Codex CLI that supports `tui.status_line_provider` (verified with 0.173.0). Codex appends the active agent label, such as `Main [default]`, when the session tracks multiple threads. To inherit the layout in a named profile, remove its `tui.status_line` and `tui.status_line_provider` overrides from `<profile>.config.toml`.

Passing the shell’s `CODEX_HOME` explicitly keeps project dotenv files from selecting a different user config. Run the command while other processes are not saving Codex settings. Codex and wbfy do not share a write lock on an existing config. On Linux, updating an existing Codex config requires Python 3 and a `cp` that supports `--preserve=mode,ownership,xattr` to keep the file’s access controls.

Generated standalone test workflows stream output. Log capture and upload are enabled together. Set the repository Actions variable `UPLOAD_TEST_LOG` to `true` to save and upload a log after success or failure with 14-day retention. Enable this only for secret-free test output: artifact files do not receive GitHub console secret masking. Artifact names include the OS, job check-run ID, and run attempt so each job and rerun retains its own log.
