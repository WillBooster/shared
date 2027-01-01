import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { z } from 'zod';

import { fetchGitHubIdentityToken, fetchWithRetry } from './http.js';

const defaultServiceUrl = 'https://pkg-preflight.up.railway.app';
const timeoutMilliseconds = 5 * 60 * 1000;

const manifestSchema = z.object({
  name: z.string(),
  publishConfig: z.object({ access: z.string().optional(), registry: z.string().optional() }).optional(),
  version: z.string(),
});

const responseSchema = z.object({
  json: z.object({
    /** Absent while the service only warns. */
    stopsRelease: z.boolean().optional(),
    outcome: z.string(),
    baselineVersion: z.string().optional(),
    findings: z.array(z.object({ ruleId: z.string(), filePath: z.string().optional(), hardFail: z.boolean() })),
    refusals: z.array(z.object({ ruleId: z.string(), filePath: z.string().optional() })).optional(),
  }),
});

/**
 * Lets pkg-preflight inspect the archive that npm would publish from `pkgDir` to npmjs.org. CI would refuse that version
 * in every repository that updates to it, and npm keeps a published version, so call this before any registry and any tag
 * has the version. The identity
 * token proves the repository, the commit, and the run, with which the service records a refusal. The service decides
 * whether a refusal throws or only warns. An archive that it cannot inspect only
 * causes a warning, since those repositories inspect it again.
 */
export async function inspectReleaseArchive(
  pkgDir: string,
  env: Record<string, string | undefined>,
  runNpm: (args: string[]) => Promise<unknown>
): Promise<void> {
  const { name, publishConfig, version } = manifestSchema.parse(
    JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'))
  );
  // Another registry, or npm for a scoped package without public access, may keep the package private.
  const isPublic = !name.startsWith('@') || publishConfig?.access === 'public';
  if (publishConfig?.registry !== 'https://registry.npmjs.org/' || !isPublic) {
    console.info(
      `pkg-preflight does not inspect ${name}, whose publishConfig does not name npmjs.org and public access.`
    );
    return;
  }

  const archive = await pack(pkgDir, runNpm);
  let result: z.infer<typeof responseSchema>['json'];
  try {
    const identityToken = env.ACTIONS_ID_TOKEN_REQUEST_URL && (await fetchGitHubIdentityToken(env, 'pkg-preflight'));
    const response = await fetchWithRetry(
      `${env.PKG_PREFLIGHT_URL ?? defaultServiceUrl}/rpc/inspectReleaseArchive`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ json: { archive, identityToken, name, version } }),
        signal: AbortSignal.timeout(timeoutMilliseconds),
      },
      { repeatable: true }
    );
    if (!response.ok) throw new Error(`pkg-preflight answered with ${response.status}: ${await response.text()}`);
    result = responseSchema.parse(await response.json()).json;
  } catch (error) {
    console.warn(`Could not inspect the archive of ${name}@${version} before its release:`, error);
    return;
  }

  const comparison = result.baselineVersion ? `compared with ${result.baselineVersion}` : 'with no published version';
  const refusals = result.refusals?.length ? result.refusals : result.findings.filter(({ hardFail }) => hardFail);
  const reasons = refusals.map(({ filePath, ruleId }) => `${ruleId} in ${filePath ?? 'the package'}`).join(', ');
  const message = `pkg-preflight refuses ${name}@${version}, ${comparison}: ${reasons}.`;
  if (result.stopsRelease)
    throw new Error(
      `${message} npm does not have this version. Change the named code so that it no longer does what the rule reports, and never split or hide it.`
    );
  if (refusals.length > 0) console.warn(`${message} The release goes on.`);
  else if (result.outcome === 'pass') console.info(`pkg-preflight accepts ${name}@${version}, ${comparison}.`);
  else console.warn(`pkg-preflight could not decide on ${name}@${version}, ${comparison}: ${result.outcome}.`);
}

/** Returns the archive in Base64. Throws if the package cannot be packed, which `npm publish` could not do either. */
async function pack(pkgDir: string, runNpm: (args: string[]) => Promise<unknown>): Promise<string> {
  const destination = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-release-archive-'));
  try {
    // `npm publish` also runs the lifecycle scripts, which can change the archive. `npm pack` leaves out this one.
    await runNpm(['run', 'prepublishOnly', '--if-present', '--prefix', pkgDir]);
    await runNpm(['pack', pkgDir, '--pack-destination', destination]);
    const [fileName = ''] = fs.readdirSync(destination);
    return fs.readFileSync(path.join(destination, fileName), 'base64');
  } finally {
    fs.rmSync(destination, { force: true, recursive: true });
  }
}
