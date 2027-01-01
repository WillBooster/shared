import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { z } from 'zod';

import { fetchWithRetry } from './http.js';

const defaultServiceUrl = 'https://pkg-preflight.up.railway.app';
const timeoutMilliseconds = 5 * 60 * 1000;

const responseSchema = z.object({
  json: z.object({
    verdict: z.string(),
    outcome: z.string(),
    baselineVersion: z.string().optional(),
    findings: z.array(z.object({ ruleId: z.string(), filePath: z.string().optional(), hardFail: z.boolean() })),
    refusals: z.array(z.object({ ruleId: z.string(), filePath: z.string().optional() })).optional(),
  }),
});

/**
 * Throws if pkg-preflight refuses the archive that npm would publish from `pkgDir` to npmjs.org. CI would refuse that
 * version in every repository that updates to it, and npm keeps a published version, so call this before any registry
 * and any tag has the version. An archive that cannot be inspected only causes a warning, since those repositories
 * inspect it again.
 */
export async function inspectReleaseArchive(
  pkgDir: string,
  env: Record<string, string | undefined>,
  runNpm: (args: string[]) => Promise<unknown>
): Promise<void> {
  const { name, version } = z
    .object({ name: z.string(), version: z.string() })
    .parse(JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8')));
  const destination = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-release-archive-'));
  let result: z.infer<typeof responseSchema>['json'];
  try {
    // `npm publish` also runs the lifecycle scripts, which can change the archive. `npm pack` leaves out this one.
    await runNpm(['run', 'prepublishOnly', '--if-present', '--prefix', pkgDir]);
    await runNpm(['pack', pkgDir, '--pack-destination', destination]);
    const [fileName = ''] = fs.readdirSync(destination);
    const archive = fs.readFileSync(path.join(destination, fileName), 'base64');
    const response = await fetchWithRetry(
      `${env.PKG_PREFLIGHT_URL ?? defaultServiceUrl}/rpc/inspectReleaseArchive`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ json: { archive, name, version } }),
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
  if (result.verdict === 'fail') {
    const reasons = describe(result.findings.filter(({ hardFail }) => hardFail));
    throw new Error(
      `pkg-preflight refuses ${name}@${version}, ${comparison}: ${reasons}. Nothing was published or tagged. Change the code that it names, and release again.`
    );
  }
  if (result.outcome !== 'pass') {
    const reasons = result.refusals?.length ? describe(result.refusals) : result.outcome;
    console.warn(`pkg-preflight may refuse ${name}@${version} in security updates, ${comparison}: ${reasons}`);
    return;
  }
  console.info(`pkg-preflight accepts ${name}@${version}, ${comparison}.`);
}

function describe(items: { ruleId: string; filePath?: string }[]): string {
  return items.map(({ filePath, ruleId }) => `${ruleId} in ${filePath ?? 'the package'}`).join(', ');
}
