import path from 'node:path';

import { logger } from '../logger.js';
import type { PackageConfig } from '../packageConfig.js';
import { mergeAgentSettingsFile } from '../utils/agentSettingsFile.js';
import { getWillBoosterCoAuthorTrailer } from './agents.js';

/**
 * The user-level settings written by `generate-user-agent-configs` turn Claude Code's attribution
 * off, and Claude Code then tells the model to omit attribution lines even when the repository's
 * instructions ask for the co-author trailer. The repository's settings take precedence over the
 * user's, so the trailer becomes Claude Code's own attribution here. `pr` and `sessionUrl` stay off
 * explicitly so that they never depend on how Claude Code merges the two `attribution` objects.
 */
const claudeProjectSettings = {
  attribution: {
    commit: getWillBoosterCoAuthorTrailer('Claude Code'),
    pr: '',
    sessionUrl: false,
  },
};

export async function generateClaudeProjectSettings(config: PackageConfig): Promise<void> {
  return logger.functionIgnoringException('generateClaudeProjectSettings', async () => {
    // Claude Code rejects a settings file with comments.
    await mergeAgentSettingsFile(path.resolve(config.dirPath, '.claude/settings.json'), claudeProjectSettings, false);
  });
}
