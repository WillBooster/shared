import { findWillBoosterOrganization } from '@willbooster/shared-lib/src';

import { getAdminsTeamId } from './organizationSetup.js';

/** Whether wbfy keeps the repository's custom release caller, which only organizations with an `admins` team do. */
export function isSkippedReleaseCaller(repoAuthor: string | undefined, uses: string | undefined): boolean {
  if (getAdminsTeamId(repoAuthor) === undefined) return false;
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
