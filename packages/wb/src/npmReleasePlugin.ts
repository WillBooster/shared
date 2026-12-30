/**
 * The package's main export: a semantic-release plugin that stands in for `@semantic-release/npm`, whose bundled npm
 * CLI brings a vulnerable tar into lockfiles. An override aliases that name to this package, so semantic-release and
 * multi-semantic-release load it as `@semantic-release/npm`. It runs the npm CLI on PATH, since `bun publish` cannot
 * create provenance. A publishable package must declare `publishConfig.registry`.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import semver from 'semver';
import { z } from 'zod';

import type { Logger } from './release/draftRelease.js';
import { fetchWithRetry } from './release/http.js';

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

  const { name, registry } = target;
  if (isOfficialRegistry(registry) && (await canExchangeOidcToken(name, context))) return;
  // semantic-release pushes the version tag before publishing, so a rejected token must fail here.
  await runNpm(['whoami', '--registry', registry], registry, context);
}

export function prepare(pluginConfig: unknown, context: ReleaseContext): void {
  const packageJsonPath = path.join(resolvePackageDir(pluginConfig, context), 'package.json');
  const { version } = context.nextRelease;
  context.logger.log(`Write version ${version} to ${packageJsonPath}`);
  const content = fs.readFileSync(packageJsonPath, 'utf8');
  const manifest = JSON.parse(content) as Record<string, unknown>;
  const indent = /^\{\r?\n([\t ]+)/u.exec(content)?.[1] ?? 2;
  fs.writeFileSync(packageJsonPath, `${JSON.stringify({ ...manifest, version }, undefined, indent)}\n`);
}

export async function publish(pluginConfig: unknown, context: ReleaseContext): Promise<PublishedRelease | false> {
  const target = readPublishTarget(pluginConfig, context);
  if (!target) return false;

  const distTag = getDistTag(context);
  await runNpm(
    ['publish', resolvePackageDir(pluginConfig, context), '--tag', distTag, '--registry', target.registry],
    target.registry,
    context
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
    target.registry,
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

/**
 * Checks that npm trusts this workflow to publish the package. npm repeats the exchange when it publishes, but falls
 * back silently, so without this check a missing trusted publisher would fail only after the tag push.
 */
async function canExchangeOidcToken(packageName: string, { env, logger }: Context): Promise<boolean> {
  const { ACTIONS_ID_TOKEN_REQUEST_TOKEN: requestToken, ACTIONS_ID_TOKEN_REQUEST_URL: requestUrl } = env;
  if (!requestToken || !requestUrl) return false;

  const url = new URL(requestUrl);
  url.searchParams.set('audience', `npm:${officialRegistryHost}`);
  const idTokenResponse = await fetchWithRetry(url.href, { headers: { Authorization: `Bearer ${requestToken}` } });
  if (!idTokenResponse.ok) {
    logger.log(`GitHub issued no OIDC token: ${idTokenResponse.status} ${await idTokenResponse.text()}`);
    return false;
  }
  const { value: idToken } = z.object({ value: z.string() }).parse(await idTokenResponse.json());
  const exchangeResponse = await fetchWithRetry(
    `https://${officialRegistryHost}/-/npm/v1/oidc/token/exchange/package/${encodeURIComponent(packageName)}`,
    { method: 'POST', headers: { Authorization: `Bearer ${idToken}` } },
    { repeatable: true }
  );
  if (!exchangeResponse.ok) {
    logger.log(`npm trusts no publisher of ${packageName} here: ${exchangeResponse.status}`);
    return false;
  }
  logger.log(`npm trusts this workflow to publish ${packageName}`);
  return true;
}

async function runNpm(args: string[], registry: string, { cwd, env, stderr, stdout }: Context): Promise<void> {
  const tempDirPath = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-npm-'));
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      const configArgs = env.NPM_TOKEN ? ['--userconfig', writeUserConfig(tempDirPath, registry, env)] : [];
      const child = spawn('npm', [...args, ...configArgs], {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      // Not inherited: semantic-release masks secrets in its own streams.
      child.stdout.pipe(stdout, { end: false });
      child.stderr.pipe(stderr, { end: false });
      child.on('error', reject).on('close', resolve);
    });
    if (code !== 0) throw new Error(`npm ${args.join(' ')} exited with ${code}.`);
  } finally {
    fs.rmSync(tempDirPath, { force: true, recursive: true });
  }
}

/**
 * Writes the user's npm configuration with NPM_TOKEN, which npm does not read itself, as the token for the registry.
 * The line comes first, and the project's .npmrc outranks the file, so a token that either holds for the registry wins:
 * the release workflow passes the npmjs.org token in NPM_TOKEN and that of another registry in .npmrc.
 */
function writeUserConfig(dirPath: string, registry: string, env: Context['env']): string {
  const originalPath = env.NPM_CONFIG_USERCONFIG ?? path.join(os.homedir(), '.npmrc');
  const original = fs.existsSync(originalPath) ? fs.readFileSync(originalPath, 'utf8') : '';
  const { host, pathname } = new URL(registry);
  const filePath = path.join(dirPath, '.npmrc');
  // npm expands the variable.
  const tokenLine = `//${host}${pathname.replace(/\/?$/u, '/')}:_authToken=\${NPM_TOKEN}`;
  fs.writeFileSync(filePath, `${tokenLine}\n${original}`);
  return filePath;
}
