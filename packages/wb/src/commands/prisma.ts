import fs from 'node:fs';
import path from 'node:path';

import { resolveCascade } from '@willbooster/shared-lib-node/src';
import type { EnvReaderOptions } from '@willbooster/shared-lib-node/src';
import { getErrorMessage } from '@willbooster/shared-lib/src';
import type { CommandModule, InferredOptionTypes } from 'yargs';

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
import { sharedOptionsBuilder } from '../sharedOptionsBuilder.js';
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

const builder = {} as const;

export const prismaCommand: CommandModule = {
  command: 'prisma',
  aliases: ['db'],
  describe:
    "Run database commands. Use '--' to stop wb option parsing and forward the remaining arguments to Prisma. Drizzle projects use drizzle-kit, and deploy/migrate/reset apply cf-native D1 migrations with cf. Example: wb prisma migrate-dev -- --name init",
  builder: (yargs) => {
    return yargs
      .parserConfiguration({ 'populate--': true })
      .command(cleanUpLitestreamCommand)
      .command(createLitestreamConfigCommand)
      .command(deployCommand)
      .command(deployForceCommand)
      .command(generateCommand)
      .command(listBackupsCommand)
      .command(migrateCommand)
      .command(migrateDevCommand)
      .command(resetCommand)
      .command(restoreCommand)
      .command(seedCommand)
      .command(studioCommand)
      .command(defaultCommand)
      .demandCommand()
      .strict(false); // Allow unknown options to be passed through
  },
  handler() {
    // Do nothing
  },
};

const cleanUpLitestreamCommand: CommandModule<unknown, InferredOptionTypes<typeof builder>> = {
  command: 'cleanup-litestream',
  describe: 'Clean up temporal Litestream files',
  builder,
  async handler(argv) {
    const allProjects = await findDatabaseOrmProjects(argv);
    for (const { orm, project } of prepareForRunningDatabaseOrmCommand('db cleanup-litestream', allProjects)) {
      await runWithSpawn(getDatabaseOrmScripts(orm).cleanUpLitestream(project), project, argv);
    }
  },
};

const createLitestreamConfigBuilder = {
  ...builder,
  output: {
    description: 'Output path of the Litestream configuration file.',
    type: 'string',
    default: '/etc/litestream.yml',
  },
  'env-refs': {
    description:
      'Write the R2 credentials as ${VAR} placeholders that Litestream expands from the runtime environment, instead of embedding decrypted values. Allows generating the config during secret-less image builds.',
    type: 'boolean',
  },
} as const;

const createLitestreamConfigCommand: CommandModule<
  unknown,
  InferredOptionTypes<typeof createLitestreamConfigBuilder>
> = {
  command: 'create-litestream-config',
  describe: 'Create Litestream configuration file',
  builder: createLitestreamConfigBuilder,
  async handler(argv) {
    const allProjects = await findDatabaseOrmProjects(argv);
    // With --env-refs, every value comes from the committed plaintext fnox defaults so generation
    // stays possible in secret-less builds (reading `project.env` would spawn `fnox export`).
    const envRefs = argv['env-refs'];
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
};

const deployCommand: CommandModule<unknown, InferredOptionTypes<typeof builder>> = {
  command: 'deploy',
  describe: 'Apply migration to DB without initializing it',
  builder,
  async handler(argv) {
    const allProjects = await findDatabaseProjects(argv, true);
    const unknownOptions = extractUnknownOptions(argv);
    for (const databaseProject of prepareForRunningDatabaseOrmCommand('db deploy', allProjects)) {
      await runWithSpawn(
        buildMigrationScript('deploy', databaseProject, unknownOptions),
        databaseProject.project,
        argv
      );
    }
  },
};

const deployForceCommand: CommandModule<unknown, InferredOptionTypes<typeof builder>> = {
  command: 'deploy-force',
  describe: "Force to apply migration to DB utilizing Litestream's backup without initializing it",
  builder,
  async handler(argv) {
    const allProjects = await findDatabaseOrmProjects(argv);
    for (const { orm, project } of prepareForRunningDatabaseOrmCommand('db deploy-force', allProjects)) {
      await runWithSpawn(getDatabaseOrmScripts(orm).deployForce(project), project, argv);
    }
  },
};

const generateCommand: CommandModule<unknown, InferredOptionTypes<typeof builder>> = {
  command: 'generate',
  describe: 'Generate ORM client code',
  builder,
  async handler(argv) {
    const allProjects = await findDatabaseOrmProjects(argv);
    const unknownOptions = extractUnknownOptions(argv);
    for (const { orm, project } of prepareForRunningDatabaseOrmCommand('db generate', allProjects)) {
      await runWithSpawn(getDatabaseOrmScripts(orm).generate(project, unknownOptions), project, argv);
    }
  },
};

const litestreamConfigBuilder = {
  ...builder,
  config: {
    description: 'Path of the Litestream configuration file.',
    type: 'string',
  },
} as const;

const listBackupsCommand: CommandModule<unknown, InferredOptionTypes<typeof litestreamConfigBuilder>> = {
  command: 'list-backups',
  describe: 'List Litestream backups',
  builder: litestreamConfigBuilder,
  async handler(argv) {
    const allProjects = await findDatabaseOrmProjects(argv);
    for (const { orm, project } of prepareForRunningDatabaseOrmCommand('db list-backups', allProjects)) {
      await runWithSpawn(getDatabaseOrmScripts(orm).listBackups(project, argv.config), project, argv);
    }
  },
};

const migrateBuilder = {
  ...builder,
  'check-idempotency': {
    description: 'Run the migration command twice to confirm it is idempotent.',
    type: 'boolean',
  },
} as const;

const migrateCommand: CommandModule<unknown, InferredOptionTypes<typeof migrateBuilder>> = {
  command: 'migrate',
  describe: 'Apply migration to DB with initializing it',
  builder: migrateBuilder,
  async handler(argv) {
    const allProjects = await findDatabaseProjects(argv, true);
    const unknownOptions = extractUnknownOptions(argv, ['check-idempotency']);
    for (const databaseProject of prepareForRunningDatabaseOrmCommand('db migrate', allProjects)) {
      const { project } = databaseProject;
      await runWithSpawn(buildMigrationScript('migrate', databaseProject, unknownOptions), project, argv);
      if (shouldCheckIdempotency(project, argv.checkIdempotency)) {
        if (isProductionEnvironment(project)) {
          console.info(colorize('yellow', `Skipping idempotency check for ${project.name} in production environment.`));
        } else {
          await runWithSpawn(buildMigrationScript('deploy', databaseProject, unknownOptions), project, argv);
        }
      }
    }
  },
};

function shouldCheckIdempotency(project: Project, checkIdempotency: boolean | undefined): boolean {
  return checkIdempotency ?? isDockerEnabled(project);
}

function isProductionEnvironment(project: Project): boolean {
  return isProjectEnvironment(project, 'production');
}

const migrateDevCommand: CommandModule<unknown, InferredOptionTypes<typeof builder>> = {
  command: 'migrate-dev',
  describe: 'Create a migration file',
  builder,
  async handler(argv) {
    const allProjects = await findDatabaseOrmProjects(argv);
    const unknownOptions = extractUnknownOptions(argv);
    for (const { orm, project } of prepareForRunningDatabaseOrmCommand('db migrate-dev', allProjects)) {
      await runWithSpawn(getDatabaseOrmScripts(orm).migrateDev(project, unknownOptions), project, argv);
    }
  },
};

const resetCommand: CommandModule<unknown, InferredOptionTypes<typeof builder>> = {
  command: 'reset',
  describe: 'Reset DB',
  builder,
  async handler(argv) {
    const allProjects = await findDatabaseProjects(argv, true);
    const unknownOptions = extractUnknownOptions(argv);
    for (const databaseProject of prepareForRunningDatabaseOrmCommand('db reset', allProjects)) {
      await runWithSpawn(buildMigrationScript('reset', databaseProject, unknownOptions), databaseProject.project, argv);
    }
    // A chosen state directory holds the only local state the caller asked to reset.
    if (process.env.WB_ENV !== 'test' && !allProjects.some(({ project }) => getChosenLocalStateDir(project))) {
      process.env.WB_ENV = 'test';
      for (const databaseProject of prepareForRunningDatabaseOrmCommand(
        'WB_ENV=test db reset',
        await findDatabaseProjects(argv, true)
      )) {
        await runWithSpawn(
          buildMigrationScript('reset', databaseProject, unknownOptions),
          databaseProject.project,
          argv
        );
      }
    }
  },
};

const restoreBuilder = {
  ...litestreamConfigBuilder,
  output: {
    description: 'Output path of the restored database. Defaults to "<db|drizzle|prisma>/restored.sqlite3".',
    type: 'string',
  },
} as const;

const restoreCommand: CommandModule<unknown, InferredOptionTypes<typeof restoreBuilder>> = {
  command: 'restore',
  describe: 'Restore DB from a Litestream backup or Turso',
  builder: restoreBuilder,
  async handler(argv) {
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
};

const seedBuilder = {
  ...builder,
  file: {
    alias: 'f',
    description: 'Path of the seed script.',
    type: 'string',
  },
} as const;

const seedCommand: CommandModule<unknown, InferredOptionTypes<typeof seedBuilder>> = {
  command: 'seed',
  describe: 'Populate DB with seed data',
  builder: seedBuilder,
  async handler(argv) {
    const allProjects = await findDatabaseOrmProjects(argv);
    for (const { orm, project } of prepareForRunningDatabaseOrmCommand('db seed', allProjects)) {
      await runWithSpawn(
        withLocalD1IfNeeded(orm, project, getDatabaseOrmScripts(orm).seed(project, argv.file)),
        project,
        argv
      );
    }
  },
};

const studioBuilder = {
  ...builder,
  'db-url-or-path': {
    description: 'URL or path to the database',
    type: 'string',
  },
  restored: {
    description: 'Whether to open the default restored database (<db|prisma>/restored.sqlite3).',
    type: 'boolean',
  },
} as const;

const studioCommand: CommandModule<unknown, InferredOptionTypes<typeof studioBuilder>> = {
  command: 'studio [db-url-or-path]',
  describe: 'Open database studio',
  builder: studioBuilder,
  async handler(argv) {
    if (argv.restored && argv.dbUrlOrPath) {
      throw new Error('You cannot specify both --restored and --db-url-or-path.');
    }

    const allProjects = await findDatabaseOrmProjects(argv);
    const unknownOptions = extractUnknownOptions(argv, ['db-url-or-path', 'restored']);
    for (const { orm, project } of prepareForRunningDatabaseOrmCommand('db studio', allProjects)) {
      // Resolved against the project directory because prismaScripts.studio resolves a relative
      // path against the CLI process directory, which differs for workspace descendants.
      const dbUrlOrPath = argv.restored
        ? path.resolve(project.dirPath, project.prismaDirName, 'restored.sqlite3')
        : argv.dbUrlOrPath?.toString();
      await runWithSpawn(
        withLocalD1IfNeeded(orm, project, getDatabaseOrmScripts(orm).studio(project, dbUrlOrPath, unknownOptions)),
        project,
        argv
      );
    }
  },
};

const defaultCommandBuilder = { args: { type: 'array' } } as const;

const defaultCommand: CommandModule<unknown, InferredOptionTypes<typeof defaultCommandBuilder>> = {
  command: '$0 <args..>',
  describe:
    "Pass the command and arguments to the detected ORM as is. Additional Prisma flags can also be forwarded after '--'.",
  builder: defaultCommandBuilder,
  async handler(argv) {
    const allProjects = await findDatabaseOrmProjects(argv);
    const script = (argv.args?.join(' ') ?? '').trimEnd();
    const unknownOptions = extractUnknownOptions(argv, ['args']);
    const fullCommand = [script, unknownOptions].filter(Boolean).join(' ');
    for (const { orm, project } of prepareForRunningDatabaseOrmCommand(`db ${fullCommand}`, allProjects)) {
      const command = orm === 'prisma' ? `PRISMA ${fullCommand}` : buildDrizzleKitCommand(project, fullCommand);
      await runWithSpawn(withLocalD1IfNeeded(orm, project, command), project, argv);
    }
  },
};

/**
 * The command of `wb db deploy|migrate|reset`, which migrates the package's local D1 bindings
 * with the mechanism wb selects for them, as `wb start` does: the ORM's own command runs first
 * (a Drizzle reset may remove the local D1), drizzle-kit is skipped when the D1 its config
 * targets is migrated cf-natively, and it gets the local D1 URL only when its config targets D1.
 */
function buildMigrationScript(
  kind: 'deploy' | 'migrate' | 'reset',
  { orm, project }: DatabaseProject,
  unknownOptions: string
): string {
  const cfNativeD1Commands = buildCfNativeD1DatabaseCommands(project, resolveCloudflareMode(project), kind) ?? [];
  const drizzleTargetsD1 = orm === 'drizzle' && usesDrizzleKitForD1(project);
  // Beside cf-native D1 migrations, Drizzle has a migration of its own only for a config targeting another database.
  const runsOrm =
    orm === 'prisma' ||
    (orm === 'drizzle' &&
      (cfNativeD1Commands.length === 0 || (!drizzleTargetsD1 && findDrizzleConfig(project) !== undefined)));
  if (!runsOrm && unknownOptions) {
    throw new Error(`wb db ${kind} forwards options only to an ORM, which does not migrate the D1 of ${project.name}.`);
  }
  const ormCommand = orm && runsOrm ? getDatabaseOrmScripts(orm)[kind](project, unknownOptions) : undefined;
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

/**
 * Extract unknown options from argv to pass to ORM commands.
 */
export function extractUnknownOptions(argv: Record<string, unknown>, knownOptions: string[] = []): string {
  const unknownOptions: string[] = [];

  const sharedOptionKeys = Object.keys(sharedOptionsBuilder);
  const sharedOptionAliases = Object.values(sharedOptionsBuilder)
    .flatMap((option) => {
      if ('alias' in option) {
        return Array.isArray(option.alias) ? option.alias : [option.alias];
      }
      return [];
    })
    .map(String);

  const allKnownOptions = new Set([...knownOptions, ...sharedOptionKeys, ...sharedOptionAliases, '--', '_', '$0']);

  for (const [key, value] of Object.entries(argv)) {
    if (!allKnownOptions.has(key)) {
      // Skip camelCase versions of kebab-case options to avoid duplication
      // If we have both 'create-only' and 'createOnly', prefer the kebab-case version
      const kebabCaseKey = key.replaceAll(/[A-Z]/g, (match) => `-${match.toLowerCase()}`);
      if (kebabCaseKey !== key && argv[kebabCaseKey] !== undefined) {
        continue; // Skip camelCase version if kebab-case exists
      }

      if (typeof value === 'boolean' && value) {
        unknownOptions.push(`--${key}`);
      } else if (typeof value === 'string' || typeof value === 'number') {
        unknownOptions.push(`--${key}`, String(value));
      } else if (Array.isArray(value)) {
        for (const item of value) {
          unknownOptions.push(`--${key}`, String(item));
        }
      }
    }
  }

  const passthroughArgs = Array.isArray(argv['--']) ? argv['--'].map(String) : [];
  return buildShellCommand([...unknownOptions, ...passthroughArgs]);
}
