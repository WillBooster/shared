/**
 * The package's main export: a semantic-release plugin that stands in for `@semantic-release/npm`, whose bundled npm
 * CLI brings a vulnerable tar into lockfiles. An override aliases that name to this package, so a configuration that
 * still names the original loads it too. It runs the npm CLI on PATH, since `bun publish` cannot
 * create provenance. A publishable package must declare `publishConfig.registry`.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import semver from 'semver';
import { z } from 'zod';

import { inspectReleaseArchive } from './release/archiveInspection.js';
import type { Logger } from './release/draftRelease.js';

interface Context {
  cwd: string;
  env: Record<string, string | undefined>;
  logger: Logger;
  stderr: NodeJS.WritableStream;
  stdout: NodeJS.WritableStream;
}

interface ReleaseContext extends Context {
  nextRelease: { channel?: string | null; version: string };
}

interface PublishedRelease {
  channel: string;
  name: string;
  url: string | undefined;
}

interface PublishTarget {
  name: string;
  registry: string;
}

const officialRegistryHost = 'registry.npmjs.org';

/**
 * npm's signing client resends a transparency log entry whose response it lost, then fails on the conflict with its own
 * entry. npm signs before it uploads the package, and signs with a new key in each run, so running it again is safe.
 */
const transparencyLogErrorCode = 'TLOG_CREATE_ENTRY_ERROR';

const configSchema = z.object({
  npmPublish: z.boolean().optional(),
  pkgRoot: z.string().trim().min(1).optional(),
  tarballDir: z.never('`tarballDir` is not supported.').optional(),
});

const manifestSchema = z.object({
  name: z.string().min(1),
  private: z.boolean().optional(),
  publishConfig: z.object({ registry: z.url().optional() }).optional(),
});

export async function verifyConditions(pluginConfig: unknown, context: Context): Promise<void> {
  const target = readPublishTarget(pluginConfig, context);
  if (!target) return;

  // semantic-release pushes the version tag before publishing, so a missing permission must fail here.
  if (!isOfficialRegistry(target.registry)) {
    await runNpm(['whoami', '--registry', target.registry], context);
    return;
  }
  // `npm whoami` knows no trusted publishing. A dry run exchanges the OIDC token as the publish does, but only warns
  // when that leaves it without credentials.
  const packageDirPath = resolvePackageDir(pluginConfig, context);
  // --force: package.json may still hold a published version, since prepare writes the next one later.
  const dryRunArgs = ['publish', packageDirPath, '--dry-run', '--force', '--ignore-scripts', '--tag', 'latest'];
  // A quieter configured log level would hide the warning.
  const output = await runNpm([...dryRunArgs, '--loglevel', 'warn', '--registry', target.registry], context);
  if (output.includes('requires you to be logged in')) {
    throw new Error(`npm trusts no publisher of ${target.name} here, and the npm configuration holds no token.`);
  }
}

export async function prepare(pluginConfig: unknown, context: ReleaseContext): Promise<void> {
  const packageDirPath = resolvePackageDir(pluginConfig, context);
  const packageJsonPath = path.join(packageDirPath, 'package.json');
  const { version } = context.nextRelease;
  context.logger.log(`Write version ${version} to ${packageJsonPath}`);
  const content = fs.readFileSync(packageJsonPath, 'utf8');
  const manifest = JSON.parse(content) as Record<string, unknown>;
  const indent = /^\{\r?\n([\t ]+)/u.exec(content)?.[1] ?? 2;
  fs.writeFileSync(packageJsonPath, `${JSON.stringify({ ...manifest, version }, undefined, indent)}\n`);

  // semantic-release pushes the version tag after this step.
  const target = readPublishTarget(pluginConfig, context);
  if (target && isOfficialRegistry(target.registry)) {
    await inspectReleaseArchive(packageDirPath, context.env, (args) => runNpm(args, context));
  }
}

export async function publish(pluginConfig: unknown, context: ReleaseContext): Promise<PublishedRelease | false> {
  const target = readPublishTarget(pluginConfig, context);
  if (!target) return false;

  const distTag = getDistTag(context);
  const publishArgs = ['publish', resolvePackageDir(pluginConfig, context), '--tag', distTag];
  // A configured `silent` log level would hide the error code.
  await runNpm(
    [...publishArgs, '--loglevel', 'notice', '--registry', target.registry],
    context,
    transparencyLogErrorCode
  );
  return describeRelease(target, distTag, context);
}

/** Runs instead of `publish` for a version already released on another channel. */
export async function addChannel(pluginConfig: unknown, context: ReleaseContext): Promise<PublishedRelease | false> {
  const target = readPublishTarget(pluginConfig, context);
  if (!target) return false;

  const distTag = getDistTag(context);
  await runNpm(
    ['dist-tag', 'add', `${target.name}@${context.nextRelease.version}`, distTag, '--registry', target.registry],
    context
  );
  return describeRelease(target, distTag, context);
}

/** Returns `undefined` when the configuration or a private manifest rules out publishing. */
function readPublishTarget(pluginConfig: unknown, context: Context): PublishTarget | undefined {
  const manifest = manifestSchema.parse(
    JSON.parse(fs.readFileSync(path.join(resolvePackageDir(pluginConfig, context), 'package.json'), 'utf8'))
  );
  if (configSchema.parse(pluginConfig).npmPublish === false || manifest.private) {
    context.logger.log(`Skip the npm registry for ${manifest.name}, which is private or has npmPublish disabled`);
    return;
  }
  const registry = manifest.publishConfig?.registry;
  if (!registry) throw new Error(`Set publishConfig.registry in the package.json of ${manifest.name}.`);
  return { name: manifest.name, registry };
}

function resolvePackageDir(pluginConfig: unknown, { cwd }: Context): string {
  return path.resolve(cwd, configSchema.parse(pluginConfig).pkgRoot ?? '.');
}

/** npm refuses a dist-tag that is a version range, such as the channel of a maintenance branch. */
function getDistTag({ nextRelease: { channel } }: ReleaseContext): string {
  if (!channel) return 'latest';
  return semver.validRange(channel) ? `release-${channel}` : channel;
}

function describeRelease(
  { name, registry }: PublishTarget,
  distTag: string,
  { nextRelease: { version } }: ReleaseContext
): PublishedRelease {
  return {
    channel: distTag,
    name: `npm package (@${distTag} dist-tag)`,
    url: isOfficialRegistry(registry) ? `https://www.npmjs.com/package/${name}/v/${version}` : undefined,
  };
}

function isOfficialRegistry(registry: string): boolean {
  return new URL(registry).host === officialRegistryHost;
}

/** Returns what npm printed. npm reads its credentials itself. Runs npm once more if it fails with `retriedErrorCode`. */
async function runNpm(args: string[], context: Context, retriedErrorCode?: string): Promise<string> {
  const { cwd, env, logger, stderr, stdout } = context;
  let output = '';
  const code = await new Promise<number | null>((resolve, reject) => {
    const child = spawn('npm', args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    for (const [source, destination] of [
      [child.stdout, stdout],
      [child.stderr, stderr],
    ] as const) {
      source.setEncoding('utf8').on('data', (chunk: string) => {
        output += chunk;
      });
      // Not inherited: semantic-release masks secrets in its own streams.
      source.pipe(destination, { end: false });
    }
    child.on('error', reject).on('close', resolve);
  });
  if (code !== 0 && retriedErrorCode && output.includes(retriedErrorCode)) {
    logger.log(`Run npm ${args[0]} again after ${retriedErrorCode}`);
    return runNpm(args, context);
  }
  if (code !== 0) throw new Error(`npm ${args.join(' ')} exited with ${code}.`);
  return output;
}
