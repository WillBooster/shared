export {
  getDeclaredWorkspacePatterns,
  getMeaningfulDeclaredWorkspacePatterns,
  getSeededBaselineGlob,
  hasImplicitWorkspaceBaseline,
  isInRepositoryWorkspacePattern,
  isInsideRealRoot,
  normalizeWorkspacePatternBody,
  resolveBunWorkspacePackageJsonPaths,
  resolveWorkspacePackageJsonPaths,
} from './bunWorkspaces.js';
export type { WorkspacesDeclaration } from './bunWorkspaces.js';
export { normalizeBunLockfile } from './bunLockfile.js';
export { consumesDockerEnv } from './dockerfile.js';
export {
  envOptions,
  hasProjectFnoxConfig,
  isExported,
  readEnvironmentVariables,
  MissingFnoxProfileError,
  readAndApplyEnvironmentVariables,
  readFnoxEnvironmentVariables,
  removeNpmAndYarnEnvironmentVariables,
  resolveCascade,
  resolveFallbackWbEnv,
  shouldSuppressEnvironmentOutput,
} from './env.js';
export type { EnvReaderOptions } from './env.js';
export { sha256Hex, timingSafeEqualString } from './crypto.js';
export { isErrnoException } from './errno.js';
export { existsAsync } from './exists.js';
export { expandEnv } from './expandEnv.js';
export { getGlobIgnore, globIgnore } from './glob.js';
export { calculateHashFromFiles, canSkipSeed, updateHashFromFiles } from './hash.js';
export { isProcessAlive } from './process.js';
export { spawnAsync } from './spawn.js';
export type { SpawnAsyncOptions, SpawnAsyncReturns } from './spawn.js';
export { treeKill } from './treeKill.js';
export { writeFileAtomic, writeFileAtomicSync } from './writeFileAtomic.js';
export type { WriteFileAtomicOptions } from './writeFileAtomic.js';
