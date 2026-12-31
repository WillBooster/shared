import fs from 'node:fs';
import path from 'node:path';

import { type Context, defineCommand, UsageError } from '@willbooster/args';
import { resolveCascade } from '@willbooster/shared-lib-node/src';
import type { EnvReaderOptions } from '@willbooster/shared-lib-node/src';
import { getErrorMessage } from '@willbooster/shared-lib/src';

import type { DatabaseOrm, Project } from '../project.js';
import {
  findDescendantProjects,
  findSelfProject,
  getAbsoluteFileDatabaseUrlPath,
  isProjectEnvironment,
} from '../project.js';
import {
  buildDrizzleKitCommand,
  drizzleScripts,
  findDrizzleConfig,
  usesDrizzleKitForD1,
} from '../scripts/drizzleScripts.js';
import { buildCfNativeD1DatabaseCommands, selectLocalD1Migrations } from '../scripts/localD1Scripts.js';
import { prismaScripts } from '../scripts/prismaScripts.js';
import { runWithSpawn } from '../scripts/run.js';
import { isTursoDatabaseUrl, restoreTursoDatabase } from '../scripts/tursoRestore.js';
import { sharedOptions } from '../sharedOptions.js';
import { isDockerEnabled } from '../utils/ci.js';
import {
  assertSingleProjectForChosenStateDir,
  getChosenLocalStateDir,
  wrapWithLocalD1DatabaseUrl,
} from '../utils/cloudflare.js';
import { findCloudflareConfigPath, resolveCloudflareMode } from '../utils/cloudflareConfig.js';
import { colorize } from '../utils/colorize.js';
import { collectPlaintextFnoxValues } from '../utils/fnoxToml.js';
import { buildShellCommand } from '../utils/shell.js';
import { prepareForRunningCommand } from './commandUtils.js';
import { standardWbEnvModes } from './genDockerEnv.js';

const forwardingSubcommandEpilogue = "Unknown options and arguments after '--' are forwarded to the detected ORM.";
const migrationForwardingSubcommandEpilogue =
  "Unknown options and arguments after '--' are forwarded only to an ORM migration step (never to cf) and are rejected when migrations run through cf alone.";

const nonForwardingSubcommand = {
  doubleDash: 'positional',
  unknownOptions: 'error',
  check(_args: unknown, { unknown }: Context) {
    if (unknown.length > 0) {
      throw new UsageError(
        'Unknown options cannot be passed to this subcommand (place subcommand options after the subcommand name).'
      );
    }
  },
} as const;

const cleanUpLitestreamCommand = defineCommand({
  name: 'cleanup-litestream',
  description: 'Clean up temporal Litestream files',
  ...nonForwardingSubcommand,
  options: sharedOptions,
  async run(argv) {
    const allProjects = await findDatabaseOrmProjects(argv);
    for (const { orm, project } of prepareForRunningDatabaseOrmCommand('db cleanup-litestream', allProjects)) {
      await runWithSpawn(getDatabaseOrmScripts(orm).cleanUpLitestream(project), project, argv);
    }
  },
});

const createLitestreamConfigOptions = {
  output: {
    description: 'Output path of the Litestream configuration file.',
    type: 'string',
    default: '/etc/litestream.yml',
  },
  envRefs: {
    description:
      'Write the R2 credentials as ${VAR} placeholders that Litestream expands from the runtime environment, instead of embedding decrypted values. Allows generating the config during secret-less image builds.',
    type: 'boolean',
  },
} as const;

const createLitestreamConfigCommand = defineCommand({
  name: 'create-litestream-config',
  description: 'Create Litestream configuration file',
  ...nonForwardingSubcommand,
  options: { ...sharedOptions, ...createLitestreamConfigOptions },
  async run(argv) {
    const allProjects = await findDatabaseOrmProjects(argv);
    // With --env-refs, every value comes from the committed plaintext fnox defaults so generation
    // stays possible in secret-less builds (reading `project.env` would spawn `fnox export`).
    const envRefs = argv.envRefs;
    // With --env-refs the profile must be selected EXPLICITLY: the cascade's implicit
    // development fallback (auto-cascade with no WB_ENV/NODE_ENV) or a nonstandard mode could
    // make Litestream back up the wrong database, and the intended call sites (secret-less
    // image builds / entrypoints) have no other guard.
    const processEnvView = envRefs ? (findSelfProject(argv, false)?.env ?? {}) : {};
    const explicitlySelected =
      Boolean(argv.cascadeEnv) ||
      Boolean(processEnvView.WB_ENV) ||
      Boolean(argv.cascadeNodeEnv && processEnvView.NODE_ENV);
    if (envRefs && !explicitlySelected) {
      throw new Error('With --env-refs, select the profile explicitly: export WB_ENV or pass --cascade-env=<mode>.');
    }
    const envName = envRefs ? resolveCascade(argv) : undefined;
    if (envRefs && !envName) {
      throw new Error('No environment selected; pass --cascade-env=<mode> (or drop --auto-cascade-env=false).');
    }
    if (envRefs && envName && !standardWbEnvModes.has(envName)) {
      throw new Error(`WB_ENV must be one of ${[...standardWbEnvModes].join(', ')}, but is ${envName}.`);
    }
    // Resolved only for Drizzle candidates: Prisma needs no fnox value at all, and the collector
    // validates every entry of the ancestor fnox.toml chain, so resolving it needlessly would let
    // an unrelated non-bakeable entry abort the generation.
    const plainEnvFor =
      envRefs && envName
        ? (project: Project) => collectPlaintextFnoxValues(project.dirPath, project.rootDirPath, envName)
        : undefined;
    const envOverrideFor = (orm: DatabaseOrm, project: Project): Record<string, string | undefined> | undefined =>
      envRefs ? (orm === 'drizzle' ? (plainEnvFor?.(project) ?? {}) : {}) : undefined;
    const selectedProjects = selectLitestreamConfigProjects(allProjects, envRefs, envOverrideFor);
    for (const { orm, project } of prepareForRunningDatabaseOrmCommand(
      'db create-litestream-config',
      selectedProjects
    )) {
      createLitestreamConfig(project, orm, argv.output, envRefs, envOverrideFor(orm, project));
    }
  },
});

const deployCommand = defineCommand({
  name: 'deploy',
  description: 'Apply migration to DB without initializing it',
  epilogue: migrationForwardingSubcommandEpilogue,
  options: sharedOptions,
  async run(argv, context) {
    const allProjects = await findDatabaseProjects(argv, true);
    const forwardedOptions = buildForwardedOptions(context);
    for (const databaseProject of prepareForRunningDatabaseOrmCommand('db deploy', allProjects)) {
      await runWithSpawn(
        buildMigrationScript('deploy', databaseProject, forwardedOptions),
        databaseProject.project,
        argv
      );
    }
  },
});

const deployForceCommand = defineCommand({
  name: 'deploy-force',
  description: "Force to apply migration to DB utilizing Litestream's backup without initializing it",
  ...nonForwardingSubcommand,
  options: sharedOptions,
  async run(argv) {
    const allProjects = await findDatabaseOrmProjects(argv);
    for (const { orm, project } of prepareForRunningDatabaseOrmCommand('db deploy-force', allProjects)) {
      await runWithSpawn(getDatabaseOrmScripts(orm).deployForce(project), project, argv);
    }
  },
});

const generateCommand = defineCommand({
  name: 'generate',
  description: 'Generate ORM client code',
  epilogue: forwardingSubcommandEpilogue,
  options: sharedOptions,
  async run(argv, context) {
    const allProjects = await findDatabaseOrmProjects(argv);
    // wb gives `--no-hints` to every `prisma generate` by itself.
    const prismaContext = {
      rest: context.rest.filter((word) => word !== '--no-hints'),
      unknown: context.unknown.filter((word) => word !== '--no-hints'),
    };
    for (const { orm, project } of prepareForRunningDatabaseOrmCommand('db generate', allProjects)) {
      const forwardedOptions = buildForwardedOptions(orm === 'prisma' ? prismaContext : context);
      await runWithSpawn(getDatabaseOrmScripts(orm).generate(project, forwardedOptions), project, argv);
    }
  },
});

const litestreamConfigOptions = {
  config: {
    description: 'Path of the Litestream configuration file.',
    type: 'string',
  },
} as const;

const listBackupsCommand = defineCommand({
  name: 'list-backups',
  description: 'List Litestream backups',
  ...nonForwardingSubcommand,
  options: { ...sharedOptions, ...litestreamConfigOptions },
  async run(argv) {
    const allProjects = await findDatabaseOrmProjects(argv);
    for (const { orm, project } of prepareForRunningDatabaseOrmCommand('db list-backups', allProjects)) {
      await runWithSpawn(getDatabaseOrmScripts(orm).listBackups(project, argv.config), project, argv);
    }
  },
});

const migrateOptions = {
  checkIdempotency: {
    description: 'Run the migration command twice to confirm it is idempotent.',
    type: 'boolean',
  },
} as const;

const migrateCommand = defineCommand({
  name: 'migrate',
  description: 'Apply migration to DB with initializing it',
  epilogue: migrationForwardingSubcommandEpilogue,
  options: { ...sharedOptions, ...migrateOptions },
  async run(argv, context) {
    const allProjects = await findDatabaseProjects(argv, true);
    const forwardedOptions = buildForwardedOptions(context);
    for (const databaseProject of prepareForRunningDatabaseOrmCommand('db migrate', allProjects)) {
      const { project } = databaseProject;
      await runWithSpawn(buildMigrationScript('migrate', databaseProject, forwardedOptions), project, argv);
      if (shouldCheckIdempotency(project, argv.checkIdempotency)) {
        if (isProductionEnvironment(project)) {
          console.info(colorize('yellow', `Skipping idempotency check for ${project.name} in production environment.`));
        } else {
          await runWithSpawn(buildMigrationScript('deploy', databaseProject, forwardedOptions), project, argv);
        }
      }
    }
  },
});

function shouldCheckIdempotency(project: Project, checkIdempotency: boolean | undefined): boolean {
  return checkIdempotency ?? isDockerEnabled(project);
}

function isProductionEnvironment(project: Project): boolean {
  return isProjectEnvironment(project, 'production');
}

const migrateDevCommand = defineCommand({
  name: 'migrate-dev',
  description: 'Create a migration file',
  epilogue: forwardingSubcommandEpilogue,
  options: sharedOptions,
  async run(argv, context) {
    const allProjects = await findDatabaseOrmProjects(argv);
    const forwardedOptions = buildForwardedOptions(context);
    for (const { orm, project } of prepareForRunningDatabaseOrmCommand('db migrate-dev', allProjects)) {
      await runWithSpawn(getDatabaseOrmScripts(orm).migrateDev(project, forwardedOptions), project, argv);
    }
  },
});

const resetCommand = defineCommand({
  name: 'reset',
  description: 'Reset DB',
  epilogue: migrationForwardingSubcommandEpilogue,
  options: sharedOptions,
  async run(argv, context) {
    const allProjects = await findDatabaseProjects(argv, true);
    const forwardedOptions = buildForwardedOptions(context);
    for (const databaseProject of prepareForRunningDatabaseOrmCommand('db reset', allProjects)) {
      await runWithSpawn(
        buildMigrationScript('reset', databaseProject, forwardedOptions),
        databaseProject.project,
        argv
      );
    }
    // A chosen state directory holds the only local state the caller asked to reset.
    if (process.env.WB_ENV !== 'test' && !allProjects.some(({ project }) => getChosenLocalStateDir(project))) {
      process.env.WB_ENV = 'test';
      for (const databaseProject of prepareForRunningDatabaseOrmCommand(
        'WB_ENV=test db reset',
        await findDatabaseProjects(argv, true)
      )) {
        await runWithSpawn(
          buildMigrationScript('reset', databaseProject, forwardedOptions),
          databaseProject.project,
          argv
        );
      }
    }
  },
});

const restoreOptions = {
  ...litestreamConfigOptions,
  output: {
    description: 'Output path of the restored database. Defaults to "<db|drizzle|prisma>/restored.sqlite3".',
    type: 'string',
  },
} as const;

const restoreCommand = defineCommand({
  name: 'restore',
  description: 'Restore DB from a Litestream backup or Turso',
  ...nonForwardingSubcommand,
  options: { ...sharedOptions, ...restoreOptions },
  async run(argv) {
    const allProjects = await findDatabaseOrmProjects(argv);
    for (const { orm, project } of prepareForRunningDatabaseOrmCommand('db restore', allProjects)) {
      const output = argv.output ?? getDefaultRestoreOutput(project, orm);
      if (isTursoDatabaseUrl(project.env.DATABASE_URL)) {
        if (argv.dryRun) {
          console.info(`Would restore Turso database to ${output}.`);
          continue;
        }
        await restoreTursoDatabase({
          authToken: project.env.DATABASE_AUTH_TOKEN,
          databaseUrl: project.env.DATABASE_URL,
          outputPath: path.resolve(project.dirPath, output),
        });
        console.info(colorize('green', `Restored Turso database to ${output}.`));
        continue;
      }
      await runWithSpawn(getDatabaseOrmScripts(orm).restore(project, output, argv.config), project, argv);
    }
  },
});

const seedOptions = {
  file: {
    alias: 'f',
    description: 'Path of the seed script.',
    type: 'string',
  },
} as const;

const seedCommand = defineCommand({
  name: 'seed',
  description: 'Populate DB with seed data',
  ...nonForwardingSubcommand,
  options: { ...sharedOptions, ...seedOptions },
  async run(argv) {
    const allProjects = await findDatabaseOrmProjects(argv);
    for (const { orm, project } of prepareForRunningDatabaseOrmCommand('db seed', allProjects)) {
      await runWithSpawn(
        withLocalD1IfNeeded(orm, project, getDatabaseOrmScripts(orm).seed(project, argv.file)),
        project,
        argv
      );
    }
  },
});

const studioOptions = {
  restored: {
    description: 'Whether to open the default restored database (<db|prisma>/restored.sqlite3).',
    type: 'boolean',
  },
} as const;

const studioCommand = defineCommand({
  name: 'studio',
  description: 'Open database studio',
  epilogue: forwardingSubcommandEpilogue,
  options: { ...sharedOptions, ...studioOptions },
  positionals: {
    // A database URL can contain an authentication token.
    dbUrlOrPath: { type: 'string', named: true, secret: true, description: 'URL or path to the database' },
  },
  async run(argv, context) {
    if (argv.restored && argv.dbUrlOrPath) {
      throw new Error('You cannot specify both --restored and --db-url-or-path.');
    }

    const allProjects = await findDatabaseOrmProjects(argv);
    const forwardedOptions = buildForwardedOptions(context);
    for (const { orm, project } of prepareForRunningDatabaseOrmCommand('db studio', allProjects)) {
      // Resolved against the project directory because prismaScripts.studio resolves a relative
      // path against the CLI process directory, which differs for workspace descendants.
      const dbUrlOrPath = argv.restored
        ? path.resolve(project.dirPath, project.prismaDirName, 'restored.sqlite3')
        : argv.dbUrlOrPath;
      await runWithSpawn(
        withLocalD1IfNeeded(orm, project, getDatabaseOrmScripts(orm).studio(project, dbUrlOrPath, forwardedOptions)),
        project,
        argv
      );
    }
  },
});

export const prismaCommand = defineCommand({
  name: 'prisma',
  aliases: ['db'],
  description: 'Run database commands for Prisma, Drizzle, or Cloudflare D1',
  epilogue:
    "Any other command and its options go to the detected ORM as they are. Use '--' to stop wb option parsing and forward the remaining arguments to Prisma. Unknown options and '--' forwarding apply to passthrough commands and deploy, generate, migrate, migrate-dev, reset, and studio (the other subcommands reject them); for deploy/migrate/reset, forwarded arguments go only to an ORM migration step (never to cf) and are rejected when migrations run through cf alone. Drizzle projects use drizzle-kit, and deploy/migrate/reset apply cf-native D1 migrations with cf. Example: wb prisma migrate-dev -- --name init",
  doubleDash: 'separate',
  unknownOptions: 'separate',
  options: sharedOptions,
  positionals: {
    args: { type: 'string', required: true, variadic: true, secret: true, description: 'Command for the detected ORM' },
  },
  commands: [
    cleanUpLitestreamCommand,
    createLitestreamConfigCommand,
    deployCommand,
    deployForceCommand,
    generateCommand,
    listBackupsCommand,
    migrateCommand,
    migrateDevCommand,
    resetCommand,
    restoreCommand,
    seedCommand,
    studioCommand,
  ],
  async run(argv, context) {
    const allProjects = await findDatabaseOrmProjects(argv);
    const fullCommand = [argv.args.join(' '), buildForwardedOptions(context)].filter(Boolean).join(' ');
    for (const { orm, project } of prepareForRunningDatabaseOrmCommand(`db ${fullCommand}`, allProjects)) {
      const command = orm === 'prisma' ? `PRISMA ${fullCommand}` : buildDrizzleKitCommand(project, fullCommand);
      await runWithSpawn(withLocalD1IfNeeded(orm, project, command), project, argv);
    }
  },
});

/**
 * The command of `wb db deploy|migrate|reset`, which migrates the package's local D1 bindings
 * with the mechanism wb selects for them, as `wb start` does: the ORM's own command runs first
 * (a Drizzle reset may remove the local D1), drizzle-kit is skipped when the D1 its config
 * targets is migrated cf-natively, and it gets the local D1 URL only when its config targets D1.
 */
function buildMigrationScript(
  kind: 'deploy' | 'migrate' | 'reset',
  { orm, project }: DatabaseProject,
  forwardedOptions: string
): string {
  const cfNativeD1Commands = buildCfNativeD1DatabaseCommands(project, resolveCloudflareMode(project), kind) ?? [];
  const drizzleTargetsD1 = orm === 'drizzle' && usesDrizzleKitForD1(project);
  // Beside cf-native D1 migrations, Drizzle has a migration of its own only for a config targeting another database.
  const runsOrm =
    orm === 'prisma' ||
    (orm === 'drizzle' &&
      (cfNativeD1Commands.length === 0 || (!drizzleTargetsD1 && findDrizzleConfig(project) !== undefined)));
  if (!runsOrm && forwardedOptions) {
    throw new Error(`wb db ${kind} forwards options only to an ORM, which does not migrate the D1 of ${project.name}.`);
  }
  const ormCommand = orm && runsOrm ? getDatabaseOrmScripts(orm)[kind](project, forwardedOptions) : undefined;
  return [
    ...(ormCommand ? [drizzleTargetsD1 ? withLocalD1IfNeeded('drizzle', project, ormCommand) : ormCommand] : []),
    ...cfNativeD1Commands,
  ].join(' && ');
}

/**
 * Make Drizzle commands work on Cloudflare D1 projects by pointing DATABASE_URL
 * at the local miniflare D1 SQLite file.
 */
function withLocalD1IfNeeded(orm: DatabaseOrm, project: Project, script: string): string {
  return orm === 'drizzle' ? wrapWithLocalD1DatabaseUrl(project, resolveCloudflareMode(project), script) : script;
}

// At a monorepo root, multiple workspace projects can qualify — for a Drizzle `file:` URL, the
// root project and a server package resolve the same root-relative database, so their configs
// would be identical; pick one instead of failing. Every candidate must resolve (an unresolvable
// one is a configuration error, not a silent skip), and without --env-refs the rendered R2
// credentials must also match, because equal database paths alone do not imply equal
// configurations. (Prisma paths resolve per project directory and thus never collapse.)
export function selectLitestreamConfigProjects(
  allProjects: DatabaseOrmProject[],
  envRefs?: boolean,
  envOverrideFor?: (orm: DatabaseOrm, project: Project) => Record<string, string | undefined> | undefined
): DatabaseOrmProject[] {
  if (allProjects.length <= 1) return allProjects;

  const uniqueDbPaths = new Set(
    allProjects.map(({ orm, project }) =>
      path.resolve(
        project.dirPath,
        getLitestreamDbPath(project, orm, envRefs ? (envOverrideFor?.(orm, project) ?? {}) : undefined)
      )
    )
  );
  const uniqueCredentials = new Set(
    allProjects.map(({ project }) =>
      envRefs
        ? ''
        : JSON.stringify([
            project.env.CLOUDFLARE_R2_LITESTREAM_ACCOUNT_ID,
            project.env.CLOUDFLARE_R2_LITESTREAM_BUCKET_NAME,
            project.env.CLOUDFLARE_R2_LITESTREAM_ACCESS_KEY_ID,
            project.env.CLOUDFLARE_R2_LITESTREAM_SECRET_ACCESS_KEY,
          ])
    )
  );
  if (uniqueDbPaths.size !== 1 || uniqueCredentials.size !== 1) {
    throw new Error(
      'Creating Litestream configuration for multiple projects at once is not supported because they would overwrite each other.'
    );
  }
  return allProjects.slice(0, 1);
}

export function createLitestreamConfig(
  project: Project,
  orm: DatabaseOrm,
  configPath: string,
  envRefs?: boolean,
  plainEnv?: Record<string, string | undefined>
): void {
  const dbPath = getLitestreamDbPath(project, orm, envRefs ? (plainEnv ?? {}) : undefined);
  const credentialKeys = [
    'CLOUDFLARE_R2_LITESTREAM_ACCOUNT_ID',
    'CLOUDFLARE_R2_LITESTREAM_BUCKET_NAME',
    'CLOUDFLARE_R2_LITESTREAM_ACCESS_KEY_ID',
    'CLOUDFLARE_R2_LITESTREAM_SECRET_ACCESS_KEY',
  ] as const;
  // With --env-refs, Litestream expands the ${VAR} placeholders from the runtime environment
  // (run-litestream.sh asserts they are set), so `project.env` — whose credential values may
  // require secret decryption — is never read on this path.
  let credentialValues: Record<(typeof credentialKeys)[number], string>;
  if (envRefs) {
    credentialValues = Object.fromEntries(credentialKeys.map((key) => [key, `\${${key}}`])) as typeof credentialValues;
  } else {
    const missingEnvVars = credentialKeys.filter((key) => !project.env[key]);
    if (missingEnvVars.length > 0) {
      throw new Error(`Missing environment variables for Litestream: ${missingEnvVars.join(', ')}`);
    }
    credentialValues = Object.fromEntries(
      credentialKeys.map((key) => [key, project.env[key] as string])
    ) as typeof credentialValues;
  }

  const litestreamConfig = `snapshot:
  interval: 24h  # Create a backup per day
  retention: 72h # Keep backups for 3 days
dbs:
  - path: ${dbPath}
    busy-timeout: 5s
    checkpoint-interval: 1m
    replica:
      type: s3
      endpoint: https://${credentialValues.CLOUDFLARE_R2_LITESTREAM_ACCOUNT_ID}.r2.cloudflarestorage.com
      bucket: ${credentialValues.CLOUDFLARE_R2_LITESTREAM_BUCKET_NAME}
      access-key-id: ${credentialValues.CLOUDFLARE_R2_LITESTREAM_ACCESS_KEY_ID}
      secret-access-key: ${credentialValues.CLOUDFLARE_R2_LITESTREAM_SECRET_ACCESS_KEY}
      sync-interval: 1m
`;

  try {
    fs.writeFileSync(configPath, litestreamConfig);
    console.info(`Generated ${configPath}`);
  } catch (error) {
    const reason = getErrorMessage(error);
    throw new Error(`Failed to write ${configPath}: ${reason}`, {
      cause: error,
    });
  }
}

function getDefaultRestoreOutput(project: Project, orm: DatabaseOrm): string {
  if (orm === 'prisma') return `${project.prismaDirName}/restored.sqlite3`;
  return 'drizzle/restored.sqlite3';
}

function getLitestreamDbPath(
  project: Project,
  orm: DatabaseOrm,
  envOverride?: Record<string, string | undefined>
): string {
  if (orm === 'prisma') {
    return `${project.prismaDirName}/mount/prod.sqlite3`;
  }

  const dbPath = getAbsoluteFileDatabaseUrlPath(
    envOverride ? { env: envOverride, dirPath: project.dirPath, rootDirPath: project.rootDirPath } : project
  );
  if (!dbPath) {
    throw new Error(
      envOverride
        ? 'wb db create-litestream-config --env-refs for Drizzle requires a plaintext file: DATABASE_URL default in fnox.toml.'
        : 'wb db create-litestream-config for Drizzle requires file: DATABASE_URL.'
    );
  }
  return dbPath;
}

interface DatabaseOrmProject {
  project: Project;
  orm: DatabaseOrm;
}

/** A package `wb db deploy|migrate|reset` migrates: one with an ORM or with cf-native D1 migrations. */
interface DatabaseProject {
  project: Project;
  orm?: DatabaseOrm;
}

async function findDatabaseOrmProjects(argv: EnvReaderOptions): Promise<DatabaseOrmProject[]> {
  const projects = await findDatabaseProjects(argv, false);
  return projects.flatMap(({ orm, project }) => (orm ? [{ orm, project }] : []));
}

async function findDatabaseProjects(argv: EnvReaderOptions, includesCfNativeD1: boolean): Promise<DatabaseProject[]> {
  const projects = await findDescendantProjects(argv);
  if (!projects) {
    console.error(colorize('red', 'No project found.'));
    process.exit(1);
  }

  const filtered = projects.descendants
    .filter(
      (project) =>
        project.databaseOrm ||
        (includesCfNativeD1 &&
          findCloudflareConfigPath(project) &&
          selectLocalD1Migrations(project, resolveCloudflareMode(project)).cfNativeD1Migrations.length > 0)
    )
    .map((project) => ({ project, orm: project.databaseOrm }));
  if (filtered.length === 0) {
    console.error(colorize('red', 'No supported database ORM project found.'));
    process.exit(1);
  }
  if (includesCfNativeD1) {
    assertSingleProjectForChosenStateDir(
      filtered.map(({ project }) => project).filter((project) => findCloudflareConfigPath(project))
    );
  }
  return filtered;
}

function getDatabaseOrmScripts(orm: DatabaseOrm): typeof prismaScripts | typeof drizzleScripts {
  return orm === 'prisma' ? prismaScripts : drizzleScripts;
}

function* prepareForRunningDatabaseOrmCommand<T extends DatabaseProject>(
  commandName: string,
  projects: T[]
): Generator<T, void, unknown> {
  const ormProjectByProject = new Map(projects.map((project) => [project.project, project]));
  for (const project of prepareForRunningCommand(
    commandName,
    projects.map(({ project }) => project)
  )) {
    const ormProject = ormProjectByProject.get(project);
    if (!ormProject) throw new Error(`Failed to detect database ORM for ${project.name}.`);

    yield ormProject;
  }
}

/** The options wb does not know and the arguments after `--`, which the ORM command gets as they were given. */
export function buildForwardedOptions({ rest, unknown }: Pick<Context, 'rest' | 'unknown'>): string {
  return buildShellCommand([...unknown, ...rest]);
}
