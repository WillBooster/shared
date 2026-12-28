import { appendFile, link, mkdir, mkdtemp, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { spawnAsync } from '@willbooster/shared-lib-node/src';
import { WILLBOOSTER_ORGANIZATIONS } from '@willbooster/shared-lib/src';
import { parse as parseToml } from '@willbooster/toml';
import { z } from 'zod';

import { mergeAgentSettingsFile } from '../utils/agentSettingsFile.js';
import { fsUtil } from '../utils/fsUtil.js';
import { setTomlTableValue } from '../utils/tomlUtil.js';

/**
 * The user-level instruction file of each supported agent, relative to the home directory. These
 * apply to every repository the agent works in, so they hold only the conventions that are true on
 * every WillBooster developer machine rather than in a particular repository.
 */
const userAgentInstructionFilePaths = ['.codex/AGENTS.md', '.claude/CLAUDE.md', '.gemini/GEMINI.md'] as const;

const codexConfigDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const codexConfigSchema = z.object({
  tui: z.object({ status_line: z.unknown().optional(), status_line_provider: z.unknown().optional() }).optional(),
});

const claudeStatusLineScriptPath = path.join(os.homedir(), '.claude/statusline-command.sh');
const antigravityStatusLineScriptPath = path.join(os.homedir(), '.gemini/antigravity-cli/statusline-command.sh');
const sharedGlobalSkillsDirPath = path.join(os.homedir(), '.agents/skills');

// Agents run commands in non-interactive zsh, which by default refuses to run a command with an unmatched glob, such
// as `grep --include=*.ts`. Such shells do not read `.zshrc`, so the option must be set in `.zshenv`.
const zshenvLine = '[[ -o interactive ]] || setopt no_nomatch';

// This content is loaded into every agent session, so it is kept as short as it can be while
// staying unambiguous: e.g., the excluded organizations are written as shell brace expansion, which
// the agents read as a path condition without any runtime matching.
const userAgentInstructionContent = `- Be honest in your responses.
- Repos live under \`~/ghq/github.com\`; always clone with \`ghq get -p\`, never \`git clone\`.
- LLM/AI agent responses may take 1–2 hours; wait patiently, don't assume failure.
- No AI attribution (e.g., \`Co-Authored-By\` trailers, "Generated with ..." footers) in commits, issues, or PRs unless the user or the repository's instructions request it.
- Outside \`~/ghq/github.com/{${WILLBOOSTER_ORGANIZATIONS.join(',')}}/\`, follow the repository's contribution guide (e.g., CONTRIBUTING.md, \`.github/\`) and issue/PR templates, match its commit and code conventions, and honor its rules on AI-assisted contributions. Write its issues and PRs with only what a reviewer unfamiliar with the work needs to understand and assess it, as concisely as that context allows.
- Cite a third-party issue or PR from outside its repository only in a code span (e.g., \`owner/repo#123\`), never as a link, unless explicitly requested: GitHub creates a backlink on the cited thread.
- In anything written to a public repository (e.g., issues, PRs, comments, commits, branch names, code), never reveal a private repository's name, URL, issue/PR numbers, code, logs, or customer names unless already public or explicitly requested; state the need in general terms with a freshly written minimal reproduction instead. If visibility is unknown, run \`gh repo view <owner>/<repo> --json visibility\`.
`;

// Claude Code and Antigravity CLI pipe differently shaped session JSON to the same script, so each
// part reads whichever agent's keys are present. Antigravity CLI meters Gemini and other models
// separately, so it shows a Gemini (G) and a third-party (3rd) pair where Claude Code shows one.
// Every percentage is what is left, followed by the time until it resets.
const statusLineScriptContent = String.raw`#!/bin/sh
input=$(cat)
cwd=$(printf '%s' "$input" | jq -r '.cwd')
git_info=""
if branch=$(git -C "$cwd" symbolic-ref --short HEAD 2>/dev/null || git -C "$cwd" rev-parse --short HEAD 2>/dev/null); then
  git_info=" on git:$branch"
fi
printf '%s' "$input" | jq -j --arg home "$HOME" --arg git "$git_info" '
  def duration: floor | if . >= 86400 then "\(. / 86400 | floor)d\(. % 86400 / 3600 | floor)h"
    elif . >= 3600 then "\(. / 3600 | floor)h\(. % 3600 / 60 | floor)m"
    else "\(. / 60 | floor)m" end;
  def claudeLimit: if . == null then null else { left: (100 - .used_percentage), resetsAt: .resets_at } end;
  def antigravityLimit: if . == null then null else { left: (.remaining_fraction * 100), resetsAt: (now + .reset_in_seconds) } end;
  def limit($label): if . == null then empty
    else "\($label) \(.left | round)% (\([.resetsAt - now, 0] | max | duration))" end;
  def limits($group; $fiveHour; $weekly): [($fiveHour | limit("5h")), ($weekly | limit("week"))]
    | if length == 0 then "" else " [\($group)\(join(" | "))]" end;
  (.cwd | if . == $home or startswith($home + "/") then "~" + .[($home | length):] else . end)
  + $git
  + ((.effort.level // .model.effort | if . == null then "" else " (\(.))" end) as $effort
    | .model.display_name | if . == null then "" else " [\(sub(" \\([^)]*\\)$"; ""))\($effort)]" end)
  + (.context_window.used_percentage | if . == null then "" else " [ctx \(100 - . | round)%]" end)
  + limits(""; .rate_limits.five_hour | claudeLimit; .rate_limits.seven_day | claudeLimit)
  + limits("G: "; .quota["gemini-5h"] | antigravityLimit; .quota["gemini-weekly"] | antigravityLimit)
  + limits("3rd: "; .quota["3p-5h"] | antigravityLimit; .quota["3p-weekly"] | antigravityLimit)'
`;

/**
 * The user-level settings merged into each agent's JSON settings file, relative to the home
 * directory.
 *
 * Every agent that carries facts from one session into the next is turned off here because such
 * memory makes a session depend on invisible machine-local state: its behavior stops being
 * reproducible across developers and CI, and a stale or wrong memory silently overrides the
 * instruction files above. Codex needs no entry because its memories are opt-in
 * (`[features] memories = true` in `~/.codex/config.toml`), so leaving that flag unset is enough.
 */
const agentSettings: readonly {
  acceptsComments: boolean | 'full-line';
  obsoleteItems?: readonly unknown[];
  relativePath: string;
  settings: object;
}[] = [
  {
    relativePath: '.claude/settings.json',
    acceptsComments: false,
    /**
     * Claude Code injects its own attribution directive (a `Co-Authored-By` trailer, a "Generated
     * with" footer, and a session link) into the tool descriptions and mid-session reminders, and
     * that directive declares itself to replace earlier guidance, so the instruction file alone
     * cannot suppress it. Only this setting removes the directive at its source. Repositories of the
     * WillBooster organizations override the commit attribution with their co-author trailer in
     * their own `.claude/settings.json` (see `claudeProjectSettings.ts`). Auto memory is on by
     * default, so it must be turned off explicitly.
     */
    settings: {
      attribution: {
        commit: '',
        pr: '',
        sessionUrl: false,
      },
      autoMemoryEnabled: false,
      statusLine: {
        type: 'command',
        command: `sh '${claudeStatusLineScriptPath}'`,
      },
    },
  },
  {
    relativePath: '.gemini/antigravity-cli/settings.json',
    acceptsComments: false,
    settings: {
      enableTelemetry: false,
      statusLine: {
        type: 'command',
        command: `sh '${antigravityStatusLineScriptPath}'`,
        enabled: true,
        stack_with_default: false,
      },
    },
  },
  {
    relativePath: '.gemini/config/skills.json',
    // Antigravity CLI strips only full-line `//` comments before `JSON.parse`, so inline and block
    // comments fail to parse.
    acceptsComments: 'full-line',
    // Antigravity CLI rejects `~/...` in `skills.json` as non-absolute despite its documentation;
    // drop the `~/.agents/skills` entry written by an earlier wbfy version when writing the resolved path.
    obsoleteItems: [{ path: '~/.agents/skills' }],
    // The `skills` CLI installs global skills into `~/.agents/skills` for Codex and the agents that
    // share that global directory; for Antigravity CLI itself it installs into
    // `~/.gemini/antigravity-cli/skills/`, which Antigravity CLI already loads, so registering
    // `~/.agents/skills` makes those shared global skills visible to Antigravity CLI too.
    settings: {
      entries: [
        {
          path: sharedGlobalSkillsDirPath,
        },
      ],
    },
  },
  {
    relativePath: '.gemini/settings.json',
    // Gemini CLI strips comments before parsing its settings file, unlike Claude Code and
    // Antigravity CLI's settings.json, which reject a commented file as malformed.
    acceptsComments: true,
    settings: {
      experimental: {
        autoMemory: false,
      },
    },
  },
];

/**
 * Returns false when any file was skipped (e.g. a symlinked or unparsable file), so the command can
 * fail loudly.
 */
export async function generateUserAgentConfigs(): Promise<boolean> {
  let hasWrittenAll = await configureCodexStatusLine().catch((error: unknown) => {
    console.warn(`Skipped configuring the Codex status line: ${String(error)}`);
    return false;
  });
  for (const relativePath of userAgentInstructionFilePaths) {
    const hasWritten = await fsUtil.generateFile(path.join(os.homedir(), relativePath), userAgentInstructionContent);
    hasWrittenAll &&= hasWritten;
  }
  for (const scriptPath of [claudeStatusLineScriptPath, antigravityStatusLineScriptPath]) {
    const hasWritten = await fsUtil.generateFile(scriptPath, statusLineScriptContent);
    hasWrittenAll &&= hasWritten;
  }
  for (const { acceptsComments, obsoleteItems, relativePath, settings } of agentSettings) {
    // Awaited separately: `&&=` would skip the merge once an earlier file was skipped.
    const hasMerged = await mergeAgentSettingsFile(
      path.join(os.homedir(), relativePath),
      settings,
      acceptsComments,
      obsoleteItems
    );
    hasWrittenAll &&= hasMerged;
  }
  const hasConfiguredZshenv = await configureZshenv();
  return hasWrittenAll && hasConfiguredZshenv;
}

async function configureCodexStatusLine(): Promise<boolean> {
  const customHome = process.env.CODEX_HOME;
  const codexHome = customHome ? await realpath(`${customHome}/.`) : path.join(os.homedir(), '.codex');
  const filePath = path.join(codexHome, 'config.toml');
  if (!(await fsUtil.isConfinedWritablePath(filePath))) return false;
  const existingContent = await fsUtil.readFileIfExists(filePath, codexConfigDecoder);
  const content = existingContent ?? '';
  let updated = content;
  let setting = 'the TOML configuration';
  try {
    const { tui } = codexConfigSchema.parse(parseToml(content));
    const statusLine = [
      'model-with-reasoning',
      'current-dir',
      'git-branch',
      'branch-changes',
      'context-remaining',
      'weekly-limit',
    ];
    if (!isDeepStrictEqual(tui?.status_line, statusLine)) {
      setting = 'tui.status_line';
      updated = setTomlTableValue(content, 'tui', 'status_line', statusLine);
    }
    if (tui?.status_line_provider !== 'default') {
      setting = 'tui.status_line_provider';
      updated = setTomlTableValue(updated, 'tui', 'status_line_provider', 'default');
    }
  } catch {
    console.warn(`Skipped updating ${filePath} because ${setting} could not be edited safely.`);
    return false;
  }
  if (updated !== content) {
    try {
      await saveCodexConfig(filePath, existingContent, updated);
    } catch (error) {
      console.warn(`Could not save ${filePath}: ${String(error)}`);
      return false;
    }
  }
  return true;
}

async function saveCodexConfig(filePath: string, originalContent: string | undefined, content: string): Promise<void> {
  if (originalContent === undefined) await mkdir(path.dirname(filePath), { recursive: true });
  const dirPath = await mkdtemp(path.join(path.dirname(filePath), '.wbfy-'));
  const stagedPath = path.join(dirPath, 'config.toml');
  try {
    if (process.platform === 'darwin' && (await readMacAcl(dirPath, '.'))) {
      throw new Error(`The staging directory for ${filePath} inherited an ACL.`);
    }
    if (originalContent === undefined) {
      await writeFile(stagedPath, content, { mode: 0o600 });
      await link(stagedPath, filePath);
      return;
    }
    if (process.platform === 'linux') {
      // GNU cp can retain an inherited access ACL when the source only has mode bits.
      const clearDefaultAcl = await spawnAsync('python3', [
        '-I',
        '-S',
        '-c',
        "import os, sys; p = sys.argv[1]; acl = 'system.posix_acl_default'\nif acl in os.listxattr(p): os.removexattr(p, acl)",
        dirPath,
      ]);
      if (clearDefaultAcl.status !== 0) throw new Error(`Could not prepare private staging: ${clearDefaultAcl.stderr}`);
    }
    // BusyBox cp -p silently drops ACLs. Request explicit preservation on Linux so it fails safely.
    const preserve = process.platform === 'darwin' ? '-p' : '--preserve=mode,ownership,xattr';
    const copy = await spawnAsync('cp', [preserve, filePath, stagedPath]);
    if (copy.status !== 0) throw new Error(`Could not preserve permissions on ${filePath}: ${copy.stderr}`);
    const [original, staged] = await Promise.all([stat(filePath), stat(stagedPath)]);
    if (original.uid !== staged.uid || original.gid !== staged.gid || original.mode !== staged.mode) {
      throw new Error(`Could not preserve ownership and permissions on ${filePath}.`);
    }
    if (process.platform === 'darwin') {
      const [sourceAcl, stagedAcl] = await Promise.all([readMacAcl(path.dirname(filePath)), readMacAcl(dirPath)]);
      if (sourceAcl !== stagedAcl) throw new Error(`Could not preserve the ACL on ${filePath}.`);
    }
    await writeFile(stagedPath, content);
    if ((await fsUtil.readFileIfExists(filePath, codexConfigDecoder)) !== originalContent) {
      throw new Error(`Settings changed while updating ${filePath}. Run the command again.`);
    }
    await rename(stagedPath, filePath);
  } finally {
    await rm(dirPath, { recursive: true, force: true });
  }
}

async function configureZshenv(): Promise<boolean> {
  const filePath = path.join(os.homedir(), '.zshenv');
  if (!(await fsUtil.isConfinedWritablePath(filePath))) return false;
  const content = (await fsUtil.readFileIfExists(filePath)) ?? '';
  if (content.split('\n').includes(zshenvLine)) return true;
  await appendFile(filePath, `${content && !content.endsWith('\n') ? '\n' : ''}${zshenvLine}\n`);
  console.log(`Generated/Updated ${filePath}`);
  return true;
}

async function readMacAcl(cwd: string, entry = 'config.toml'): Promise<string> {
  const listing = await spawnAsync('/bin/ls', ['-lde', entry], { cwd });
  if (listing.status !== 0 || listing.stderr) throw new Error(`Could not read the ACL in ${cwd}: ${listing.stderr}`);
  return listing.stdout.slice(listing.stdout.indexOf('\n') + 1);
}
