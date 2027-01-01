import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { sha256Hex } from '@willbooster/shared-lib-node/src';
import { z } from 'zod';

import { fetchWithRetry } from './http.js';

const defaultServiceUrl = 'https://pkg-preflight.up.railway.app';
const timeoutMilliseconds = 5 * 60 * 1000;

const manifestSchema = z.object({
  name: z.string(),
  publishConfig: z.object({ registry: z.string().optional() }).optional(),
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
 * has the version. The service decides whether a refusal throws or only warns. An archive that it cannot inspect only
 * causes a warning, since those repositories inspect it again.
 */
export async function inspectReleaseArchive(
  pkgDir: string,
  commit: string,
  env: Record<string, string | undefined>,
  runNpm: (args: string[]) => Promise<unknown>
): Promise<void> {
  const { name, publishConfig, version } = manifestSchema.parse(
    JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'))
  );
  // The package for another registry may be private, and only this field shows the registry for certain.
  if (publishConfig?.registry !== 'https://registry.npmjs.org/') {
    console.info(
      `pkg-preflight does not inspect ${name}, whose publishConfig.registry is not https://registry.npmjs.org/.`
    );
    return;
  }

  const destination = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-release-archive-'));
  let result: z.infer<typeof responseSchema>['json'];
  try {
    // `npm publish` also runs the lifecycle scripts, which can change the archive. `npm pack` leaves out this one.
    await runNpm(['run', 'prepublishOnly', '--if-present', '--prefix', pkgDir]);
    await runNpm(['pack', pkgDir, '--pack-destination', destination]);
    const [fileName = ''] = fs.readdirSync(destination);
    const archive = fs.readFileSync(path.join(destination, fileName), 'base64');
    const repositorySha256 = sha256Hex((env.GITHUB_REPOSITORY ?? '').toLowerCase());
    const response = await fetchWithRetry(
      `${env.PKG_PREFLIGHT_URL ?? defaultServiceUrl}/rpc/inspectReleaseArchive`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ json: { archive, commit, name, repositorySha256, version } }),
        signal: AbortSignal.timeout(timeoutMilliseconds),
      },
      { repeatable: true }
    );
    if (!response.ok) throw new Error(`pkg-preflight answered with ${response.status}: ${await response.text()}`);
    result = responseSchema.parse(await response.json()).json;
  } catch (error) {
    console.warn(`Could not inspect the archive of ${name}@${version} before its release:`, error);
    return;
  } finally {
    fs.rmSync(destination, { force: true, recursive: true });
  }

  const comparison = result.baselineVersion ? `compared with ${result.baselineVersion}` : 'with no published version';
  const refusals = result.refusals?.length ? result.refusals : result.findings.filter(({ hardFail }) => hardFail);
  const reasons = refusals.map(({ filePath, ruleId }) => `${ruleId} in ${filePath ?? 'the package'}`).join(', ');
  const message = `pkg-preflight refuses ${name}@${version}, ${comparison}: ${reasons}.`;
  if (result.stopsRelease) throw new Error(`${message} npm does not have this version.`);
  if (refusals.length > 0) console.warn(`${message} The release goes on.`);
  else if (result.outcome === 'pass') console.info(`pkg-preflight accepts ${name}@${version}, ${comparison}.`);
  else console.warn(`pkg-preflight could not decide on ${name}@${version}, ${comparison}: ${result.outcome}.`);
}
