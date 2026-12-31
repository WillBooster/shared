import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';

import { setupGitHubSettings } from '../../src/github/settings.js';
import type { PackageConfig } from '../../src/packageConfig.js';
import { createConfig } from '../helpers/testConfig.js';

const enabledBoth = {
  secret_scanning: { status: 'enabled' },
  secret_scanning_push_protection: { status: 'enabled' },
};
const disabledBoth = {
  secret_scanning: { status: 'disabled' },
  secret_scanning_push_protection: { status: 'disabled' },
};

const alreadyEnabledAlerts: { getStatus: number; isArchived: boolean; putStatus: number } = {
  getStatus: 204,
  isArchived: false,
  putStatus: 204,
};

let previousToken: string | undefined;

beforeEach(() => {
  previousToken = process.env.GH_TOKEN;
  process.env.GH_TOKEN = 'dummy';
});

afterEach(() => {
  if (previousToken === undefined) delete process.env.GH_TOKEN;
  else process.env.GH_TOKEN = previousToken;
});

test('enables only secret scanning and push protection of a public repository, after the other settings', async () => {
  const { patches, warnings } = await run({}, () => Response.json({ security_and_analysis: enabledBoth }));

  expect(patches).toHaveLength(2);
  expect(patches[0]).toMatchObject({ allow_squash_merge: true });
  expect(patches[0]).not.toHaveProperty('security_and_analysis');
  expect(patches[1]).toEqual({ security_and_analysis: enabledBoth });
  expect(warnings).toEqual([]);
});

test('sends no second request when both are already enabled', async () => {
  const { patches } = await run({}, undefined, enabledBoth);

  expect(patches).toHaveLength(1);
});

// GitHub reports an internal repository as `private: true`, so its config equals a private one's.
test.each([
  ['private or internal', { isPublicRepo: false, isRepoVisibilityKnown: true }],
  ['unknown', { isPublicRepo: false, isRepoVisibilityKnown: false }],
])('sends nothing about secret scanning when the visibility is %s', async (_, overrides) => {
  const { patches } = await run(overrides);

  expect(patches).toHaveLength(1);
  expect(patches[0]).not.toHaveProperty('security_and_analysis');
});

test.each([403, 422])(
  'warns with the reason and keeps the other settings when GitHub refuses with %d',
  async (status) => {
    const { patches, warnings } = await run({}, () => Response.json({ message: 'Refused by policy' }, { status }));

    expect(patches).toHaveLength(2);
    expect(patches[0]).toMatchObject({ allow_squash_merge: true });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('WillBooster/example');
    expect(warnings[0]).toContain('Refused by policy');
  }
);

test('warns when GitHub accepts the request without enabling both', async () => {
  const { warnings } = await run({}, () => Response.json({ security_and_analysis: disabledBoth }));

  expect(warnings).toHaveLength(1);
});

test('sends nothing about secret scanning when GitHub reports that the repository became private during the run', async () => {
  const { patches, warnings } = await run({}, undefined, disabledBoth, true);

  expect(patches).toHaveLength(1);
  expect(warnings).toHaveLength(1);
});

test.each([
  ['disabled in a private repository', { isPublicRepo: false }, 404, 204, false, ['GET', 'PUT'], 0],
  ['already enabled', { isPublicRepo: false }, 204, 204, false, ['GET'], 0],
  ['refused by a policy', { isPublicRepo: false }, 404, 422, false, ['GET', 'PUT'], 1],
  ['asked for an archived repository', { isPublicRepo: false }, 404, 204, true, [], 1],
] as const)(
  'handles Dependabot alerts that are %s',
  async (_, overrides, getStatus, putStatus, isArchived, methods, warningCount) => {
    const { alertMethods, warnings } = await run(overrides, undefined, disabledBoth, true, {
      getStatus,
      isArchived,
      putStatus,
    });

    expect(alertMethods).toEqual([...methods]);
    expect(warnings).toHaveLength(warningCount);
  }
);

async function run(
  overrides: Partial<PackageConfig>,
  respondToSecurityPatch?: () => Response,
  currentSecurity: object = disabledBoth,
  isPrivateNow = false,
  alerts = alreadyEnabledAlerts
): Promise<{ alertMethods: string[]; patches: Record<string, unknown>[]; warnings: string[] }> {
  const alertMethods: string[] = [];
  const patches: Record<string, unknown>[] = [];
  const warnings: string[] = [];
  const fetchMock = spyOn(globalThis, 'fetch').mockImplementation((async (url: string, init: RequestInit) => {
    if (url.endsWith('/vulnerability-alerts')) {
      alertMethods.push(init.method ?? '');
      const status = init.method === 'GET' ? alerts.getStatus : alerts.putStatus;
      return status === 204 ? new Response(undefined, { status }) : Response.json({ message: 'Refused' }, { status });
    }
    if (init.method !== 'PATCH') return Response.json({ data: { repository: { id: 'id' } } });
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    patches.push(body);
    if (alerts.isArchived)
      return Response.json({ message: 'Repository was archived so is read-only.' }, { status: 403 });
    return 'security_and_analysis' in body && respondToSecurityPatch
      ? respondToSecurityPatch()
      : Response.json({ private: isPrivateNow, security_and_analysis: currentSecurity });
  }) as unknown as typeof fetch);
  const warnMock = spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
    warnings.push(args.join(' '));
  });
  try {
    await setupGitHubSettings(createConfig(overrides));
  } finally {
    fetchMock.mockRestore();
    warnMock.mockRestore();
  }
  return { alertMethods, patches, warnings };
}
