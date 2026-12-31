import fs from 'node:fs';
import path from 'node:path';

import { parseDocument } from '@willbooster/toml';

import { logger } from '../logger.js';
import type { PackageConfig } from '../packageConfig.js';
import { fsUtil } from '../utils/fsUtil.js';

// The four standard WB_ENV modes; staging is optional and only completed when the repository
// already declares the staging profile.
const wbEnvModes = ['development', 'test', 'staging', 'production'] as const;
type WbEnvMode = (typeof wbEnvModes)[number];

/**
 * Ensures a fnox repository defines WB_ENV for every standard mode (and NEXT_PUBLIC_WB_ENV when
 * any workspace depends on Next.js or vinext) in fnox.toml profiles, and declares the development
 * profile. Existing definitions are always left untouched. Non-fnox repositories are skipped: .env files are no longer managed.
 */
export async function ensureWbEnvDefinitions(rootConfig: PackageConfig, allConfigs: PackageConfig[]): Promise<void> {
  return logger.functionIgnoringException('ensureWbEnvDefinitions', async () => {
    const needsNextPublic = allConfigs.some((config) => requiresNextPublicWbEnv(config));
    const fnoxTomlPath = path.resolve(rootConfig.dirPath, 'fnox.toml');
    // lstat, not existsSync: existsSync is false for a DANGLING fnox.toml symlink; any fnox.toml
    // directory entry marks a fnox repository, and a refused/dangling one aborts instead of
    // being treated as a non-fnox repository while the fnox synchronization is failing.
    if (!(await fs.promises.lstat(fnoxTomlPath).catch(() => {}))) return;
    const content = await fsUtil.readFileConfinedIfExists(fnoxTomlPath);
    if (content === undefined) return;
    const updatedContent = insertWbEnvIntoFnoxToml(content, needsNextPublic);
    if (updatedContent !== undefined && updatedContent !== content) {
      await fsUtil.generateFile(fnoxTomlPath, updatedContent);
    }
  });
}

/**
 * Mirrors wb's requiresNextPublicWbEnv contract (packages/wb/src/project.ts): the framework may
 * be declared in ANY of the four dependency sections (e.g. `next` as a devDependency in a shared
 * component library), while wbfy's `depending.next` looks only at regular dependencies.
 */
function requiresNextPublicWbEnv(config: PackageConfig): boolean {
  return ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'].some((section) => {
    const dependencies = config.packageJson?.[section as 'dependencies'];
    return !!dependencies?.['next'] || !!dependencies?.['vinext'];
  });
}

export function insertWbEnvIntoFnoxToml(content: string, needsNextPublic: boolean): string | undefined {
  try {
    const document = parseDocument(content);
    const keys = needsNextPublic ? ['WB_ENV', 'NEXT_PUBLIC_WB_ENV'] : ['WB_ENV'];
    // wb selects this profile by default and fails when it is not declared.
    if (!document.hasIn(['profiles', 'development'])) {
      document.setIn(['profiles', 'development', 'secrets', 'WB_ENV'], { default: 'development' });
    }
    for (const mode of wbEnvModes) {
      if (mode === 'staging' && !document.hasIn(['profiles', mode])) continue;
      const section = mode === 'development' ? ['secrets'] : ['profiles', mode, 'secrets'];
      for (const key of keys) {
        const entry = [...section, key];
        const definition = document.getIn(entry);
        if (definition === undefined) document.setIn(entry, { default: mode });
        else warnOnUnexpectedWbEnvDefinition(key, definition, mode);
      }
    }
    return document.toString();
  } catch {
    console.warn('Skipped inserting WB_ENV into fnox.toml because it could not be edited safely.');
    return;
  }
}

/**
 * Warns when an existing WB_ENV-family definition names a different mode than the one it is
 * defined for (a typo like `prodcution` or `production1`, or a copy-pasted wrong mode): wb
 * rejects non-standard values at runtime, so surfacing the mismatch during wbfy is the earliest
 * possible signal. Encrypted fnox entries have no `default` field and are not inspected.
 */
function warnOnUnexpectedWbEnvDefinition(keyName: string, definition: unknown, mode: WbEnvMode): void {
  const value =
    typeof definition === 'string' ? definition : (definition as { default?: unknown } | undefined)?.default;
  // An EMPTY value counts as unset (wb supplies the fallback mode), not as a mismatching mode.
  if (typeof value !== 'string' || value === '' || value === mode) return;
  // A dynamic value (e.g. `NEXT_PUBLIC_WB_ENV=${WB_ENV}`) may legitimately resolve to the mode
  // through expansion, which this static check cannot evaluate — skip instead of misfiring.
  // fnox expands only `${...}` (a bare `$UNSET` stays literal).
  if (value.includes('${')) return;
  if (keyName === 'NEXT_PUBLIC_WB_ENV') {
    console.warn(
      `${keyName} in fnox.toml is "${value}" but should be "${mode}" for the ${mode} mode; wb overrides it with WB_ENV, but a direct framework build would inline this value.`
    );
    return;
  }
  console.warn(
    `${keyName} in fnox.toml is "${value}" but should be "${mode}" for the ${mode} mode; wb rejects values outside development/test/staging/production.`
  );
}
