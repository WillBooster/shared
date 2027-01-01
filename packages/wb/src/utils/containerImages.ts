import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { treeKill } from '@willbooster/shared-lib-node/src';
import { z } from 'zod';

import type { Project } from '../project.js';
import type { ContainerImage, ResolvedCloudflareConfig } from './cloudflareConfig.js';
import { resolveDeployCloudflareConfig } from './cloudflareConfig.js';
import { colorize } from './colorize.js';
import { buildShellCommand } from './shell.js';

export type ContainersRollout = 'none' | 'gradual' | 'immediate';

export const CONTAINER_IMAGE_ENV_PREFIX = 'WB_CONTAINER_IMAGE_';

const PLATFORM = 'linux/amd64';
const SHUTDOWN_SIGNALS = ['SIGHUP', 'SIGINT', 'SIGTERM', 'SIGQUIT'] as const;

const registryCredentialsSchema = z.object({
  account_id: z.string(),
  registry_host: z.string(),
  username: z.string(),
  password: z.string(),
});

interface ContainerImageDeployment {
  project: Project;
  envName: string;
  resolvedConfig: ResolvedCloudflareConfig;
  buildEnv: Readonly<Record<string, string | undefined>>;
  authEnv: Readonly<Record<string, string | undefined>>;
  /** The `--containers-rollout` flag. */
  rollout: ContainersRollout | undefined;
  dryRun: boolean | undefined;
}

interface ContainerImagePlan {
  /** The strategy to pass to `cf deploy`. */
  rollout: ContainersRollout | undefined;
  /** The image references the build gets, keyed on the variable that carries each. */
  env: Record<string, string>;
}

interface DockerfileImage {
  name: string;
  variableName: string;
  dockerfile: string;
  buildContext?: string;
  buildVars: Record<string, string>;
}

interface CommittedImageSource {
  image: DockerfileImage;
  repository: string;
  treeish: string;
  dockerfilePath: string;
  /** The image's repository and tag in the managed registry, without the account. */
  repositoryName: string;
  tag: string;
}

/**
 * Plans the given container images, which the config declares as the build will evaluate it (after
 * `gen-code`). Without the flag, a Dockerfile image gets no image to roll out, and cf takes one
 * strategy for all Containers, so a config with any container image keeps every deployed Container.
 */
export async function planContainerImages(
  deployment: ContainerImageDeployment,
  containerImages: ContainerImage[]
): Promise<ContainerImagePlan> {
  const rollout = deployment.rollout ?? (containerImages.length > 0 ? 'none' : undefined);
  return { rollout, env: await resolveImageEnv(deployment, selectDockerfileImages(containerImages), rollout) };
}

/**
 * The references `cloudflare.config.ts` must use in place of its Dockerfile images. For a
 * `gradual`/`immediate` rollout, each is the digest-pinned reference of the image built from the
 * committed build context: published by an earlier deploy, or built and pushed now. Otherwise the
 * deploy keeps the deployed Containers (`none`), so each is a placeholder that the build records but
 * the upload never sends. Either way the build builds no image: wb verifies that the config takes
 * the placeholders before any image work, and the published references again before the build.
 */
async function resolveImageEnv(
  deployment: ContainerImageDeployment,
  images: DockerfileImage[],
  rollout: ContainersRollout | undefined
): Promise<Record<string, string>> {
  if (images.length === 0) return {};
  const registryHost = deployment.project.env.CLOUDFLARE_CONTAINER_REGISTRY || 'registry.cloudflare.com';
  const placeholderEnv = Object.fromEntries(
    images.map((image) => [image.variableName, createPlaceholderReference(registryHost, image)])
  );
  assertConfigUsesImageReferences(deployment, images, placeholderEnv);
  if (rollout !== 'gradual' && rollout !== 'immediate') {
    console.info(
      `Not building container images (${images.map(({ name }) => name).join(', ')}): the deploy keeps the deployed Containers.`
    );
    return placeholderEnv;
  }
  // Every context must be clean before the first image is built.
  const sources = images.map((image) => resolveCommittedImageSource(image, deployment));
  if (deployment.dryRun) {
    for (const source of sources) {
      console.info(
        `Would reuse the published container image ${source.repositoryName}:${source.tag}, or build it from ${source.treeish} and push it.`
      );
    }
    return placeholderEnv;
  }
  const env: Record<string, string> = {};
  for (const source of sources) {
    env[source.image.variableName] = await publishImage(source, registryHost, deployment);
  }
  assertConfigUsesImageReferences(deployment, images, env);
  return env;
}

function selectDockerfileImages(containerImages: ContainerImage[]): DockerfileImage[] {
  const images: DockerfileImage[] = [];
  for (const { name, source } of containerImages) {
    if (!('dockerfile' in source)) continue;
    const variableName = toVariableName(name);
    const collidingImage = images.find((image) => image.variableName === variableName);
    if (collidingImage) {
      throw new Error(`The container images ${collidingImage.name} and ${name} share the variable ${variableName}.`);
    }
    images.push({ name, variableName, ...source, buildVars: source.buildVars ?? {} });
  }
  return images;
}

function toVariableName(imageName: string): string {
  return `${CONTAINER_IMAGE_ENV_PREFIX}${imageName.toUpperCase().replaceAll(/[^A-Z0-9]+/gu, '_')}`;
}

/** A reference in the form cf accepts for every image, which names no published image. */
function createPlaceholderReference(registryHost: string, image: DockerfileImage): string {
  return `${registryHost}/wb-unused/${toRepositoryName(image.name)}@sha256:${'0'.repeat(64)}`;
}

function toRepositoryName(imageName: string): string {
  return `wb/${imageName.toLowerCase().replaceAll(/[^a-z0-9-]/gu, '-')}`;
}

function resolveCommittedImageSource(
  image: DockerfileImage,
  { project, resolvedConfig }: ContainerImageDeployment
): CommittedImageSource {
  const dockerfile = path.resolve(project.dirPath, image.dockerfile);
  const buildContext = path.resolve(project.dirPath, image.buildContext ?? path.dirname(dockerfile));
  const dockerfilePath = path.relative(buildContext, dockerfile);
  if (dockerfilePath.startsWith('..') || path.isAbsolute(dockerfilePath)) {
    throw new Error(`The Dockerfile of the container image ${image.name} must be inside its build context.`);
  }
  const repository = runGit(['rev-parse', '--show-toplevel'], buildContext);
  const contextPath = path.relative(repository, buildContext);
  const revision = runGit(['rev-parse', 'HEAD'], repository);
  // Staged and unstaged changes both count, even when they cancel out in the working tree.
  if (runGit(['status', '--porcelain', '--untracked-files=no', '--', contextPath || '.'], repository)) {
    throw new Error(`Commit the changes to the build context of the container image ${image.name}: ${buildContext}`);
  }
  const treeish = `${revision}:${contextPath}`;
  if (!runGit(['ls-tree', '--name-only', treeish, '--', dockerfilePath], repository)) {
    throw new Error(`Commit the Dockerfile of the container image ${image.name}: ${dockerfile}`);
  }
  // Code-unit order, as the keys of images published by earlier wb versions were computed.
  const buildVars = Object.keys(image.buildVars)
    .toSorted()
    .map((name) => [name, image.buildVars[name]] as const);
  const key = createHash('sha256')
    .update(
      JSON.stringify({
        tree: runGit(['rev-parse', treeish], repository),
        workerName: resolvedConfig.workerName,
        dockerfilePath,
        buildVars,
        platform: PLATFORM,
      })
    )
    .digest('hex');
  return {
    image,
    repository,
    treeish,
    dockerfilePath,
    repositoryName: toRepositoryName(image.name),
    tag: `source-${key}`,
  };
}

function runGit(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
}

async function publishImage(
  source: CommittedImageSource,
  registryHost: string,
  deployment: ContainerImageDeployment
): Promise<string> {
  const image = `${source.repositoryName}:${source.tag}`;
  const publishedReference = await findPublishedImage(source, registryHost, deployment);
  if (publishedReference) {
    console.info(colorize('cyan', `Reusing the published container image ${image}.`));
    return publishedReference;
  }
  await buildAndPushImage(source, deployment);
  const pushedReference = await findPublishedImage(source, registryHost, deployment);
  if (!pushedReference) throw new Error(`The pushed container image ${image} is missing from the registry.`);
  return pushedReference;
}

/** The digest-pinned reference of the published image, or undefined when its tag is not published. */
async function findPublishedImage(
  { repositoryName, tag }: CommittedImageSource,
  registryHost: string,
  deployment: ContainerImageDeployment
): Promise<string | undefined> {
  const credentials = generatePullCredentials(registryHost, deployment);
  const repository = `${credentials.account_id}/${repositoryName}`;
  const response = await fetch(`https://${credentials.registry_host}/v2/${repository}/manifests/${tag}`, {
    method: 'HEAD',
    headers: {
      Authorization: `Basic ${encodeBasicCredentials(credentials)}`,
      Accept: 'application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json',
    },
  });
  if (response.status === 404) return;
  const digest = response.headers.get('Docker-Content-Digest');
  if (!response.ok || !digest) {
    throw new Error(`Failed to look up the container image ${repositoryName}:${tag}: ${response.status}`);
  }
  return `${credentials.registry_host}/${repository}@${digest}`;
}

/**
 * Leaves each deployed image in the local Docker as `<repository>:deployed`, so that a later step without credentials
 * can inspect what was deployed. The deployment has already succeeded, so a failure is only reported.
 */
export async function pullDeployedImages(
  deployment: Pick<ContainerImageDeployment, 'project' | 'envName' | 'authEnv'>,
  references: string[]
): Promise<void> {
  const { project } = deployment;
  const docker = project.env.WRANGLER_DOCKER_BIN || 'docker';
  for (const reference of references) {
    const [registryHost = '', , ...repository] = (reference.split('@')[0] ?? '').split('/');
    const tag = `${repository.join('/')}:deployed`;
    // The registry password reaches Docker only through this directory. Docker reads its current context from the same
    // directory, so the endpoint of that context has to be passed on.
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-docker-config-'));
    const removeConfigDir = (): void => fs.rmSync(configDir, { force: true, recursive: true });
    try {
      // A tag left by an earlier deploy must not pass for this one when the pull fails.
      spawnSync(docker, ['image', 'rm', tag], { env: project.env as NodeJS.ProcessEnv, stdio: 'ignore' });
      const endpoint = execFileSync(docker, ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], {
        env: project.env as NodeJS.ProcessEnv,
        encoding: 'utf8',
      }).trim();
      const auth = encodeBasicCredentials(generatePullCredentials(registryHost, deployment));
      fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify({ auths: { [registryHost]: { auth } } }), {
        mode: 0o600,
      });
      const env = { ...project.env, DOCKER_CONFIG: configDir, ...(endpoint && { DOCKER_HOST: endpoint }) };
      await runStoppingWithWb(docker, ['pull', '--platform', PLATFORM, reference], project, env, removeConfigDir);
      await runStoppingWithWb(docker, ['tag', reference, tag], project, env, removeConfigDir);
      console.info(colorize('cyan', `The deployed container image is available as ${tag}.`));
    } catch (error) {
      console.warn(colorize('yellow', `Failed to pull the deployed container image ${tag}: ${String(error)}`));
    } finally {
      removeConfigDir();
    }
  }
}

function encodeBasicCredentials({ username, password }: z.infer<typeof registryCredentialsSchema>): string {
  return Buffer.from(`${username}:${password}`).toString('base64');
}

function generatePullCredentials(
  registryHost: string,
  { project, envName, authEnv }: Pick<ContainerImageDeployment, 'project' | 'envName' | 'authEnv'>
): z.infer<typeof registryCredentialsSchema> {
  return registryCredentialsSchema.parse(
    parseJsonObject(
      execFileSync(
        'cf',
        [
          'containers',
          'registries',
          'credentials',
          'generate',
          registryHost,
          '--expiration-minutes',
          '5',
          '--permissions',
          'pull',
          '--mode',
          envName,
        ],
        // The output holds a registry password, so it is never printed.
        {
          cwd: project.dirPath,
          env: authEnv as NodeJS.ProcessEnv,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'inherit'],
        }
      )
    )
  );
}

/** cf evaluates the config for every command, and the config may print to stdout before the result. */
function parseJsonObject(stdout: string): unknown {
  for (const { index } of stdout.matchAll(/\{/gu)) {
    try {
      return JSON.parse(stdout.slice(index));
    } catch {
      // Not the start of the result.
    }
  }
  throw new Error('cf printed no registry credentials.');
}

async function buildAndPushImage(
  source: CommittedImageSource,
  { project, envName, authEnv }: ContainerImageDeployment
): Promise<void> {
  const image = `${source.repositoryName}:${source.tag}`;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-container-image-'));
  const removeDirectory = (): void => fs.rmSync(directory, { force: true, recursive: true });
  try {
    // Only the committed tree reaches Docker: uncommitted and untracked files stay out of the image.
    // A directory, not a tar stream on stdin, so that Docker applies the context's .dockerignore.
    const archive = path.join(directory, 'context.tar');
    const contextDir = path.join(directory, 'context');
    fs.mkdirSync(contextDir);
    await runStoppingWithWb(
      'git',
      ['-C', source.repository, 'archive', '--format=tar', `--output=${archive}`, source.treeish],
      project,
      project.env,
      removeDirectory
    );
    await runStoppingWithWb('tar', ['-xf', archive, '-C', contextDir], project, project.env, removeDirectory);
    console.info(colorize('cyan', `Building the container image ${image} from ${source.treeish}.`));
    await runStoppingWithWb(
      // The Docker executable cf and Wrangler run, so that the build and cf's push use the same one.
      project.env.WRANGLER_DOCKER_BIN || 'docker',
      [
        'build',
        '--load',
        '--provenance=false',
        '--platform',
        PLATFORM,
        '-f',
        path.join(contextDir, source.dockerfilePath),
        '-t',
        image,
        ...Object.entries(source.image.buildVars).flatMap(([name, value]) => ['--build-arg', `${name}=${value}`]),
        ...(project.env.VERDACCIO_TOKEN ? ['--secret', 'id=VERDACCIO_TOKEN,env=VERDACCIO_TOKEN'] : []),
        contextDir,
      ],
      project,
      project.env,
      removeDirectory
    );
  } finally {
    removeDirectory();
  }
  await runStoppingWithWb('cf', ['containers', 'push', '--tag', image, '--mode', envName], project, authEnv);
}

/**
 * Runs the command with wb's output. A shutdown signal to wb stops the command's process tree,
 * runs `cleanUp`, and then ends wb with that signal: wb registers no handler of its own while a
 * command runs, so the signal's default action would otherwise end wb alone.
 */
async function runStoppingWithWb(
  command: string,
  args: string[],
  project: Project,
  env: Readonly<Record<string, string | undefined>>,
  cleanUp?: () => void
): Promise<void> {
  console.info(colorize('cyan', `Running: ${buildShellCommand([command, ...args])}`));
  const child = spawn(command, args, { cwd: project.dirPath, env: env as NodeJS.ProcessEnv, stdio: 'inherit' });
  const handlers = SHUTDOWN_SIGNALS.map((signal) => {
    const handler = (): void => {
      removeHandlers();
      try {
        if (child.pid) treeKill(child.pid);
      } catch {
        // The command already exited.
      }
      cleanUp?.();
      process.kill(process.pid, signal);
    };
    process.on(signal, handler);
    return [signal, handler] as const;
  });
  const removeHandlers = (): void => {
    for (const [signal, handler] of handlers) process.off(signal, handler);
  };
  try {
    const status = await new Promise<number | string>((resolve) => {
      child.on('error', (error) => resolve(error.message));
      child.on('exit', (code, signal) => resolve(code ?? signal ?? 'an unknown status'));
    });
    if (status !== 0) throw new Error(`${command} ${args[0] ?? ''} failed with ${status}.`);
  } finally {
    removeHandlers();
  }
}

/**
 * Running the build with a Dockerfile image left in the config would build it from the working
 * tree, so the config must declare no Dockerfile image, and take every reference wb hands it,
 * before the build starts.
 */
function assertConfigUsesImageReferences(
  { project, envName, buildEnv }: ContainerImageDeployment,
  images: DockerfileImage[],
  env: Record<string, string>
): void {
  const containerImages =
    resolveDeployCloudflareConfig(project, envName, { ...buildEnv, ...env })?.containerImages ?? [];
  const ignoredImageNames = [
    // A planned image must keep its place with exactly the reference wb supplies.
    ...images
      .filter(({ name, variableName }) => {
        const source = containerImages.find((image) => image.name === name)?.source;
        return !source || !('reference' in source) || source.reference !== env[variableName];
      })
      .map(({ name }) => name),
    ...containerImages.filter(({ source }) => 'dockerfile' in source).map(({ name }) => name),
  ];
  if (ignoredImageNames.length > 0) {
    throw new Error(
      `cloudflare.config.ts must declare each container image built from a Dockerfile as \`{ reference: process.env.<variable> }\` while wb sets that variable: ${[...new Set(ignoredImageNames)].map((name) => `${name} (${toVariableName(name)})`).join(', ')}.`
    );
  }
}
