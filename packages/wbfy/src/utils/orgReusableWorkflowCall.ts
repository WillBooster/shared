import { findWillBoosterOrganization } from '@willbooster/shared-lib/src';

import { getAdminsTeamId } from './organizationSetup.js';

/**
 * Whether the repository follows WillBooster's release conventions: release callers map the
 * `DISCORD_WEBHOOK_URL_FOR_RELEASE` secret for notifications, and custom release callers are kept. WillBoosterLab
 * follows neither.
 */
export function followsWillBoosterReleaseConventions(repoAuthor: string | undefined): boolean {
  return getAdminsTeamId(repoAuthor) !== undefined;
}

export function isSkippedReleaseCaller(repoAuthor: string | undefined, uses: string | undefined): boolean {
  if (!followsWillBoosterReleaseConventions(repoAuthor)) return false;
  const call = parseOrgReusableWorkflowCall(uses);
  return call?.workflowName !== 'release' || call.ref !== 'main';
}

// GitHub treats owner/repository names case-insensitively, while workflow paths and refs are case-sensitive.
export function parseOrgReusableWorkflowCall(
  uses: string | undefined
): { workflowName: string; extension: string; ref: string } | undefined {
  const match = /^([^/]+)\/([^/]+)\/\.github\/workflows\/([^/@]+?)\.(ya?ml)@(.+)$/u.exec(uses ?? '');
  if (!match) return undefined;
  if (!findWillBoosterOrganization(match[1]) || match[2]!.toLowerCase() !== 'reusable-workflows') {
    return undefined;
  }
  return { workflowName: match[3]!, extension: match[4]!, ref: match[5]! };
}
