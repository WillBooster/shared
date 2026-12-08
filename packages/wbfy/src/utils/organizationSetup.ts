import type { WillBoosterOrganization } from '@willbooster/shared-lib/src';

/**
 * The `admins` team of each WillBooster organization that wbfy gives the organization-level policies: the
 * `Protect main` ruleset that team bypasses, and keeping custom release callers. WillBoosterLab lacks that setup.
 * The type makes an organization added to `WILLBOOSTER_ORGANIZATIONS` fail type checking here until it is classified.
 */
const adminsTeamIdByOrganization: Record<Exclude<WillBoosterOrganization, 'WillBoosterLab'>, number> = {
  WillBooster: 17_777_495,
  reviewfixloop: 21_055_932,
};

// A Map, unlike indexing the object, never returns inherited members such as `constructor`.
const adminsTeamIds = new Map<string, number>(Object.entries(adminsTeamIdByOrganization));

/** The `admins` team ID of the repository owner's organization, or undefined when it lacks the organization-level setup. */
export function getAdminsTeamId(owner: string | undefined): number | undefined {
  return owner === undefined ? undefined : adminsTeamIds.get(owner);
}
