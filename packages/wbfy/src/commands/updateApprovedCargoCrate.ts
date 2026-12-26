import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { lstatSync, readFileSync, renameSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';

import { isErrnoException, spawnAsync } from '@willbooster/shared-lib-node/src';
import { getErrorMessage } from '@willbooster/shared-lib/src';
import { parse } from '@willbooster/toml';
import { gte, valid } from 'semver';
import { z } from 'zod';

import releaseAgeGate from '../../configs/releaseAgeGate.json' with { type: 'json' };
import { minimumRustVersion } from '../generators/rustToolchain.js';
import { fsUtil } from '../utils/fsUtil.js';

const cratesIoSource = 'registry+https://github.com/rust-lang/crates.io-index';
const approvedCrates = new Set(releaseAgeGate.cargoExcludes);
const lockedPackageSchema = z.object({
  name: z.string(),
  version: z.string(),
  source: z.string().optional(),
  checksum: z.string().optional(),
});
type LockedPackage = z.infer<typeof lockedPackageSchema>;
const lockfileSchema = z.object({ package: z.array(lockedPackageSchema).default([]) });
const cargoConfigSchema = z.object({
  resolver: z.object({ 'lockfile-path': z.string().optional() }).optional(),
  include: z.array(z.union([z.string(), z.object({ path: z.string() })])).default([]),
});
const indexVersionSchema = z.looseObject({ vers: z.string() });
const indexReleaseSchema = indexVersionSchema.extend({
  name: z.string(),
  cksum: z.string(),
  pubtime: z.iso.datetime({ offset: true }),
  yanked: z.boolean(),
});

export async function updateApprovedCargoCrate(crate: string, version: string): Promise<void> {
  const cancellation = new AbortController();
  const handlers = (['SIGHUP', 'SIGINT', 'SIGTERM', 'SIGQUIT'] as const).map(
    (signal) => [signal, () => cancellation.abort(signal)] as const
  );
  for (const [signal, handler] of handlers) process.on(signal, handler);
  try {
    await performApprovedCargoUpdate(crate, version, cancellation.signal);
  } catch (error) {
    if (cancellation.signal.aborted) {
      const signal = cancellation.signal.reason as keyof typeof os.constants.signals;
      process.exitCode = 128 + os.constants.signals[signal];
      console.error('Cargo lockfile update was interrupted.');
    } else {
      process.exitCode = 1;
      console.error(getErrorMessage(error));
    }
  } finally {
    for (const [signal, handler] of handlers) process.off(signal, handler);
  }
}

async function performApprovedCargoUpdate(crate: string, version: string, signal: AbortSignal): Promise<void> {
  assert.ok(approvedCrates.has(crate), `${crate} is outside the Cargo release-age allowlist.`);
  assert.ok(valid(version) === version.split('+')[0], 'Supply an exact Cargo release such as 30.0.0.');
  const cargoVersionOutput = await runCargo(['--version'], signal);
  const cargoVersion = cargoVersionOutput.split(' ')[1];
  assert.ok(
    cargoVersion && valid(cargoVersion) && gte(cargoVersion, minimumRustVersion),
    `Use Cargo ${minimumRustVersion} or later.`
  );
  const manifestPath = await runCargo(['locate-project', '--workspace', '--message-format', 'plain'], signal);
  await assertDefaultCargoLockfile();
  const workspacePath = path.dirname(manifestPath);
  const lockPath = path.join(workspacePath, 'Cargo.lock');
  assert.ok(lstatSync(lockPath, { throwIfNoEntry: false })?.isFile(), 'Expected a regular workspace Cargo.lock.');
  const tmpPath = path.join(workspacePath, '.tmp');
  await mkdir(tmpPath, { recursive: true });
  const stagingPath = await mkdtemp(path.join(tmpPath, 'wbfy-cargo-update-'));
  try {
    await updateLockfile(crate, version, lockPath, path.join(stagingPath, 'Cargo.lock'), signal);
  } finally {
    await rm(stagingPath, { recursive: true, force: true });
  }
}

async function assertDefaultCargoLockfile(): Promise<void> {
  assert.ok(
    process.env.CARGO_RESOLVER_LOCKFILE_PATH === undefined,
    'Unset CARGO_RESOLVER_LOCKFILE_PATH to update the workspace Cargo.lock.'
  );
  const configDirs = [cargoHome()];
  for (let dir = process.cwd(); ; dir = path.dirname(dir)) {
    configDirs.push(path.join(dir, '.cargo'));
    if (dir === path.dirname(dir)) break;
  }
  const seen = new Set<string>();
  for (const dir of configDirs) {
    const legacy = path.join(dir, 'config');
    const legacyContent = await fsUtil.readFileIfExists(legacy);
    const configPath = legacyContent === undefined ? path.join(dir, 'config.toml') : legacy;
    await assertNoCargoLockfileOverride(configPath, seen, legacyContent);
  }
}

async function assertNoCargoLockfileOverride(configPath: string, seen: Set<string>, contents?: string): Promise<void> {
  if (seen.has(configPath)) return;
  seen.add(configPath);
  contents ??= await fsUtil.readFileIfExists(configPath);
  if (contents === undefined) return;
  const config = cargoConfigSchema.parse(parse(contents));
  assert.ok(
    config.resolver?.['lockfile-path'] === undefined,
    `Remove resolver.lockfile-path from ${configPath} to update the workspace Cargo.lock.`
  );
  for (const include of config.include) {
    await assertNoCargoLockfileOverride(
      path.resolve(path.dirname(configPath), typeof include === 'string' ? include : include.path),
      seen
    );
  }
}

async function updateLockfile(
  crate: string,
  version: string,
  lockPath: string,
  candidatePath: string,
  signal: AbortSignal
): Promise<void> {
  await copyFile(lockPath, candidatePath);
  const original = await readFile(candidatePath, 'utf8');
  const originalPackages = lockfileSchema.parse(parse(original)).package;
  const locked = new Set(originalPackages.map(packageKey));
  const cutoff = Date.now() - releaseAgeGate.days * 86_400_000;
  const stagedUpdate = ['update', '--config', `resolver.lockfile-path=${JSON.stringify(candidatePath)}`];
  await runCargo([...stagedUpdate, '--config', 'resolver.incompatible-publish-age="allow"', '--workspace'], signal);
  let candidate = await readFile(candidatePath, 'utf8');
  let packages = lockfileSchema.parse(parse(candidate)).package;
  const newReleases = newRegistryReleases(packages, locked);
  const tooYoung = await findUnderageReleases(newReleases, cutoff, signal);
  if (tooYoung.length > 0) {
    const thirdParty = newReleases.filter((entry) => !approvedCrates.has(entry.name));
    await resolveWithAgeGate(stagedUpdate, thirdParty, signal);
    candidate = await readFile(candidatePath, 'utf8');
    packages = lockfileSchema.parse(parse(candidate)).package;
    const remaining = await findUnderageReleases(newRegistryReleases(packages, locked), cutoff, signal);
    assert.ok(
      remaining.length === 0,
      `${remaining.join(', ')} is younger than ${releaseAgeGate.days} days and outside the Cargo release-age allowlist.`
    );
  }
  assert.ok(
    packages.some((entry) => entry.name === crate && entry.version === version && entry.source === cratesIoSource),
    `Cargo did not lock ${crate}@${version} from crates.io. This command requires an exact Cargo.toml pin (=<release>).`
  );
  await withCargoCacheLock(() => {
    assert.ok(
      lstatSync(lockPath, { throwIfNoEntry: false })?.isFile() && readFileSync(lockPath, 'utf8') === original,
      'Cargo.lock changed during the update. Retry with the current lockfile.'
    );
    if (candidate !== original) renameSync(candidatePath, lockPath);
  }, signal);
  console.log(`Locked ${crate}@${version} from crates.io.`);
}

async function withCargoCacheLock(publish: () => void, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  // Cargo holds this download lock from reading the old resolution through writing its update.
  const cacheLock = path.join(cargoHome(), '.package-cache');
  const [locker, ...options] = process.platform === 'darwin' ? ['/usr/bin/lockf', '-k'] : ['flock'];
  let published = false;
  let publicationError: unknown;
  // spawnAsync closes stdin immediately, so fd 3 keeps the lock alive until the CLI finishes publication.
  const args = [...options, cacheLock, '/bin/sh', '-c', 'printf 1; read -r release <&3 || :'];
  await spawnAsync(locker, args, {
    // A signal to the CLI's process group must leave the lock held while the synchronous rename finishes.
    detached: true,
    printingStderr: true,
    killOnExit: true,
    stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
    onSpawn(child) {
      const release = child.stdio[3];
      assert.ok(release instanceof Writable);
      cancelProcessGroupOnAbort(child, signal);
      child.stdout?.once('data', () => {
        try {
          if (signal.aborted) return;
          publish();
          published = true;
        } catch (error) {
          publicationError = error;
        } finally {
          release.end();
        }
      });
    },
  });
  if (published) return;
  if (publicationError !== undefined) throw publicationError;
  signal.throwIfAborted();
  throw new Error('Could not acquire the Cargo package cache lock.');
}

function cancelProcessGroupOnAbort(child: ChildProcess, signal: AbortSignal): void {
  const pid = child.pid;
  assert.ok(pid);
  const cancel = (): void => {
    try {
      process.kill(-pid, 'SIGTERM');
    } catch (error) {
      if (!isErrnoException(error) || error.code !== 'ESRCH') throw error;
    }
  };
  signal.addEventListener('abort', cancel, { once: true });
  child.once('close', () => signal.removeEventListener('abort', cancel));
}

async function resolveWithAgeGate(
  stagedUpdate: string[],
  thirdParty: LockedPackage[],
  signal: AbortSignal
): Promise<void> {
  // A newly selected parent may need to change versions to accept an older dependency.
  await runCargo(
    [
      ...stagedUpdate,
      '--config',
      `registries.crates-io.min-publish-age="${releaseAgeGate.days} days"`,
      '--config',
      'resolver.incompatible-publish-age="deny"',
      ...thirdParty.flatMap((entry) => ['-p', `${cratesIoSource}#${entry.name}@${entry.version}`]),
    ],
    signal
  );
}

function newRegistryReleases(packages: LockedPackage[], locked: ReadonlySet<string>): LockedPackage[] {
  return packages.filter((entry) => entry.source && !entry.source.startsWith('git+') && !locked.has(packageKey(entry)));
}

async function findUnderageReleases(packages: LockedPackage[], cutoff: number, signal: AbortSignal): Promise<string[]> {
  const result = await Promise.all(
    packages.map(async (entry) =>
      (await isReleaseAllowed(entry, cutoff, signal)) ? undefined : `${entry.name}@${entry.version}`
    )
  );
  return result.filter((id) => id !== undefined);
}

async function isReleaseAllowed(entry: LockedPackage, cutoff: number, signal: AbortSignal): Promise<boolean> {
  const id = `${entry.name}@${entry.version}`;
  assert.ok(entry.source === cratesIoSource, `Cannot verify the registry source for ${id}: ${entry.source}.`);
  const release = await readRegistryRelease(entry.name, entry.version, signal);
  assert.ok(release.cksum === entry.checksum, `The crates.io checksum for ${id} differs from the locked checksum.`);
  return approvedCrates.has(entry.name) || Date.parse(release.pubtime) <= cutoff;
}

async function readRegistryRelease(
  crate: string,
  version: string,
  signal: AbortSignal
): Promise<z.infer<typeof indexReleaseSchema>> {
  const id = `${crate}@${version}`;
  assert.ok(/^[\da-zA-Z_-]+$/u.test(crate), `Invalid crates.io package name for ${id}.`);
  const name = crate.toLowerCase();
  const response = await fetch(`https://index.crates.io/${registryIndexPath(name)}`, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  });
  assert.ok(response.ok, `Cannot verify ${id} against the crates.io index (HTTP ${response.status}).`);
  const index = await response.text();
  const release = index
    .trim()
    .split('\n')
    .map((line) => indexVersionSchema.parse(JSON.parse(line)))
    .find((row) => row.vers === version);
  assert.ok(release, `Cannot find ${id} in the crates.io index.`);
  const parsed = indexReleaseSchema.parse(release);
  assert.ok(parsed.name === crate, `The crates.io index returned a different crate for ${id}.`);
  assert.ok(!parsed.yanked, `${id} is yanked on crates.io.`);
  return parsed;
}

function registryIndexPath(name: string): string {
  if (name.length < 3) return `${name.length}/${name}`;
  if (name.length === 3) return `3/${name[0]}/${name}`;
  return `${name.slice(0, 2)}/${name.slice(2, 4)}/${name}`;
}

function packageKey(entry: LockedPackage): string {
  return JSON.stringify([entry.name, entry.version, entry.source, entry.checksum]);
}

function cargoHome(): string {
  return path.resolve(process.env.CARGO_HOME || path.join(os.homedir(), '.cargo'));
}

async function runCargo(args: string[], signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const result = await spawnAsync('cargo', args, {
    detached: true,
    onSpawn(child) {
      cancelProcessGroupOnAbort(child, signal);
      if (!child.stderr) return;
      createInterface({ input: child.stderr, crlfDelay: Infinity }).on('line', (line) => {
        const diagnostic = line.includes('CARGO_RESOLVER_INCOMPATIBLE_PUBLISH_AGE=allow')
          ? `help: Select a compatible third-party release at least ${releaseAgeGate.days} days old, or retry once the required release reaches that age.`
          : line;
        process.stderr.write(`${diagnostic}\n`);
      });
    },
  });
  signal.throwIfAborted();
  assert.ok(result.status === 0, `cargo ${args[0]} failed.`);
  return result.stdout.trim();
}
