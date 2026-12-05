import assert from 'node:assert/strict';
import { lstatSync, readFileSync, renameSync } from 'node:fs';
import { copyFile, mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';

import { spawnAsync } from '@willbooster/shared-lib-node/src';
import { gte, valid } from 'semver';
import { parse } from 'smol-toml';
import { z } from 'zod';

import releaseAgeGate from '../../configs/releaseAgeGate.json' with { type: 'json' };
import { minimumRustVersion } from '../generators/rustToolchain.js';

const cratesIoSource = 'registry+https://github.com/rust-lang/crates.io-index';
const approvedCrates = new Set(releaseAgeGate.cargoExcludes);
const lockedPackageSchema = z.object({
  name: z.string().regex(/^[\da-z_-]+$/iu),
  version: z.string(),
  source: z.string().optional(),
  checksum: z.string().optional(),
});
const lockfileSchema = z.object({ package: z.array(lockedPackageSchema) });
const indexVersionSchema = z.looseObject({ vers: z.string() });
const indexReleaseSchema = indexVersionSchema.extend({
  name: z.string(),
  cksum: z.string(),
  pubtime: z.iso.datetime({ offset: true }),
  yanked: z.boolean(),
});

export async function updateApprovedCargoCrate(crate: string, version: string): Promise<void> {
  assert.ok(approvedCrates.has(crate), `${crate} is outside the Cargo release-age allowlist.`);
  assert.ok(valid(version) === version.split('+')[0], 'Supply an exact Cargo release such as 30.0.0.');
  const cargoVersionOutput = await runCargo(['--version']);
  const cargoVersion = cargoVersionOutput.split(' ')[1];
  assert.ok(
    cargoVersion && valid(cargoVersion) && gte(cargoVersion, minimumRustVersion),
    `Use Cargo ${minimumRustVersion} or later.`
  );
  const manifestPath = await runCargo(['locate-project', '--workspace', '--message-format', 'plain']);
  const workspacePath = path.dirname(manifestPath);
  const lockPath = path.join(workspacePath, 'Cargo.lock');
  assert.ok(lstatSync(lockPath).isFile(), 'Expected a regular workspace Cargo.lock.');
  const tmpPath = path.join(workspacePath, '.tmp');
  await mkdir(tmpPath, { recursive: true });
  const stagingPath = path.join(tmpPath, 'wbfy-cargo-update');
  await mkdir(stagingPath, { mode: 0o700 });
  try {
    await updateLockfile(crate, version, lockPath, path.join(stagingPath, 'Cargo.lock'));
  } finally {
    await rm(stagingPath, { recursive: true, force: true });
  }
}

async function updateLockfile(crate: string, version: string, lockPath: string, candidatePath: string): Promise<void> {
  await copyFile(lockPath, candidatePath);
  const original = await readFile(candidatePath, 'utf8');
  const originalPackages = lockfileSchema.parse(parse(original)).package;
  const locked = new Set(originalPackages.map(packageKey));
  const lockedTargets = originalPackages.filter((entry) => entry.name === crate && entry.source === cratesIoSource);
  const updateSelection =
    lockedTargets.length === 1 ? ['-p', `${cratesIoSource}#${crate}`, '--precise', version] : ['--workspace'];
  const cutoff = Date.now() - releaseAgeGate.days * 86_400_000;
  await runCargo([
    'update',
    '--config',
    `resolver.lockfile-path=${JSON.stringify(candidatePath)}`,
    '--config',
    'resolver.incompatible-publish-age="allow"',
    ...updateSelection,
  ]);
  const candidate = await readFile(candidatePath, 'utf8');
  const packages = lockfileSchema.parse(parse(candidate)).package;
  assert.ok(
    packages.some((entry) => entry.name === crate && entry.version === version && entry.source === cratesIoSource),
    `Cargo did not lock ${crate}@${version} from crates.io. Set its version requirement to "=${version}" in Cargo.toml.`
  );
  const changedRegistryPackages = packages.filter(
    (entry) => entry.source && !entry.source.startsWith('git+') && !locked.has(packageKey(entry))
  );
  await Promise.all(changedRegistryPackages.map((entry) => verifyRegistryRelease(entry, cutoff)));
  assert.ok(
    lstatSync(lockPath).isFile() && readFileSync(lockPath, 'utf8') === original,
    'Cargo.lock changed during the update. Retry with the current lockfile.'
  );
  if (candidate !== original) renameSync(candidatePath, lockPath);
  console.log(`Locked ${crate}@${version} from crates.io.`);
}

async function verifyRegistryRelease(entry: z.infer<typeof lockedPackageSchema>, cutoff: number): Promise<void> {
  const id = `${entry.name}@${entry.version}`;
  assert.ok(entry.source === cratesIoSource, `Cannot verify the registry source for ${id}: ${entry.source}.`);
  const name = entry.name.toLowerCase();
  const response = await fetch(`https://index.crates.io/${registryIndexPath(name)}`, {
    signal: AbortSignal.timeout(15_000),
  });
  assert.ok(response.ok, `Cannot verify ${id} against the crates.io index (HTTP ${response.status}).`);
  const index = await response.text();
  const release = index
    .trim()
    .split('\n')
    .map((line) => indexVersionSchema.parse(JSON.parse(line)))
    .find((row) => row.vers === entry.version);
  assert.ok(release, `Cannot find ${id} in the crates.io index.`);
  const { name: indexedName, cksum, pubtime, yanked } = indexReleaseSchema.parse(release);
  assert.ok(
    indexedName === entry.name && cksum === entry.checksum && !yanked,
    `Cannot verify ${id} as a non-yanked crates.io release with the locked checksum.`
  );
  assert.ok(
    approvedCrates.has(entry.name) || Date.parse(pubtime) <= cutoff,
    `${id} is younger than ${releaseAgeGate.days} days and outside the Cargo release-age allowlist.`
  );
}

function registryIndexPath(name: string): string {
  if (name.length < 3) return `${name.length}/${name}`;
  if (name.length === 3) return `3/${name[0]}/${name}`;
  return `${name.slice(0, 2)}/${name.slice(2, 4)}/${name}`;
}

function packageKey(entry: z.infer<typeof lockedPackageSchema>): string {
  return JSON.stringify([entry.name, entry.version, entry.source, entry.checksum]);
}

async function runCargo(args: string[]): Promise<string> {
  const result = await spawnAsync('cargo', args, { printingStderr: true });
  assert.ok(result.status === 0, `cargo ${args[0]} failed.`);
  return result.stdout.trim();
}
