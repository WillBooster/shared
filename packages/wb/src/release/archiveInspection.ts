import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { z } from 'zod';

import { fetchGitHubIdentityToken, fetchWithRetry } from './http.js';

const defaultServiceUrl = 'https://pkg-preflight.up.railway.app';
const publicRegistry = 'https://registry.npmjs.org/';
/** The service belongs to the owner of this registry, so it may see these packages, but none of another private registry. */
const ownRegistry = 'https://verdaccio-production-e389.up.railway.app/';
const timeoutMilliseconds = 5 * 60 * 1000;

const manifestSchema = z.object({
  name: z.string(),
  publishConfig: z.object({ access: z.string().optional(), registry: z.string().optional() }).optional(),
  version: z.string(),
});

const responseSchema = z.object({
  json: z.object({
    stopsRelease: z.boolean().optional(),
    outcome: z.string(),
    baselineVersion: z.string().optional(),
    refusals: z.array(z.object({ ruleId: z.string(), filePath: z.string().optional() })).optional(),
  }),
});

type RunNpm = (args: string[]) => Promise<unknown>;

/**
 * Lets pkg-preflight inspect the archive that npm would publish from `pkgDir`. CI would refuse a public version in every
 * repository that updates to it, nobody inspects one of our own registry later, and a registry keeps a published version,
 * so call this before any registry and any tag has the version. The identity token proves the repository, the commit, and
 * the run, with which the service records a refusal. The service decides whether a refusal throws or only warns. An
 * archive that it cannot inspect only causes a warning.
 */
export async function inspectReleaseArchive(
  pkgDir: string,
  env: Record<string, string | undefined>,
  runNpm: RunNpm
): Promise<void> {
  const { name, publishConfig, version } = manifestSchema.parse(
    JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'))
  );
  // Another registry, or npm for a scoped package without public access, may keep the package private.
  const registry = publishConfig?.registry && new URL(publishConfig.registry).href;
  const isPublic = registry === publicRegistry && (!name.startsWith('@') || publishConfig?.access === 'public');
  const isPrivate = registry === ownRegistry;
  if (!isPublic && !isPrivate) {
    console.info(
      `pkg-preflight does not inspect ${name}, whose publishConfig names neither npmjs.org with public access nor the registry of WillBooster.`
    );
    return;
  }

  // `npm publish` also runs the lifecycle scripts, which can change the archive. `npm pack` leaves out this one.
  await runNpm(['run', 'prepublishOnly', '--if-present', '--prefix', pkgDir]);
  const { archive } = await pack([pkgDir], runNpm);
  // The service cannot read our own registry.
  const source = isPrivate ? { isPrivate, previous: await packPrevious(name, runNpm) } : {};
  let result: z.infer<typeof responseSchema>['json'];
  const signal = AbortSignal.timeout(timeoutMilliseconds);
  try {
    const identityToken =
      env.ACTIONS_ID_TOKEN_REQUEST_URL && (await fetchGitHubIdentityToken(env, 'pkg-preflight', signal));
    const response = await fetchWithRetry(
      `${env.PKG_PREFLIGHT_URL ?? defaultServiceUrl}/rpc/inspectReleaseArchive`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ json: { archive, identityToken, name, version, ...source } }),
        signal,
      },
      { repeatable: true }
    );
    if (!response.ok) throw new Error(`pkg-preflight answered with ${response.status}: ${await response.text()}`);
    result = responseSchema.parse(await response.json()).json;
  } catch (error) {
    console.warn(`Could not inspect the archive of ${name}@${version} before its release:`, error);
    return;
  }

  const comparison = result.baselineVersion ? `compared with ${result.baselineVersion}` : 'without a previous version';
  const refusals = result.refusals ?? [];
  const reasons = refusals.map(({ filePath, ruleId }) => `${ruleId} in ${filePath ?? 'the package'}`).join(', ');
  const message = `pkg-preflight refuses ${name}@${version}, ${comparison}: ${reasons}.`;
  if (result.stopsRelease)
    throw new Error(
      `${message} No registry has this version. Change the named code so that it no longer does what the rule reports, and never split or hide it.`
    );
  if (refusals.length > 0) console.warn(`${message} The release goes on.`);
  else if (result.outcome === 'pass') console.info(`pkg-preflight accepts ${name}@${version}, ${comparison}.`);
  else console.warn(`pkg-preflight could not decide on ${name}@${version}, ${comparison}: ${result.outcome}.`);
}

/** Without the previous version, such as before the first release, the service inspects the archive as a new package. */
async function packPrevious(name: string, runNpm: RunNpm): Promise<{ archive: string; version: string } | undefined> {
  try {
    // npm below 11.19 applies the age limit to `pack` even for excluded packages, and would hide a recent version.
    const { archive, fileName } = await pack(
      [`${name}@latest`, '--registry', ownRegistry, '--min-release-age', '0', '--loglevel', 'error'],
      runNpm
    );
    return { archive, version: fileName.slice(`${name.replace('@', '').replace('/', '-')}-`.length, -'.tgz'.length) };
  } catch (error) {
    console.warn(
      `Could not read the previous version of ${name}, so the archive is inspected as a new package:`,
      error
    );
    return undefined;
  }
}

/** Returns the archive in Base64. Throws if the package cannot be packed, which `npm publish` could not do either. */
async function pack(args: string[], runNpm: RunNpm): Promise<{ archive: string; fileName: string }> {
  const destination = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-release-archive-'));
  try {
    await runNpm(['pack', ...args, '--pack-destination', destination]);
    const [fileName = ''] = fs.readdirSync(destination);
    return { archive: fs.readFileSync(path.join(destination, fileName), 'base64'), fileName };
  } finally {
    fs.rmSync(destination, { force: true, recursive: true });
  }
}
