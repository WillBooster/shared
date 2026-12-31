import { spawn } from 'node:child_process';

import { defineCommand } from '@willbooster/args';
import {
  expandEnv,
  isExported,
  readFnoxEnvironmentVariables,
  removeNpmAndYarnEnvironmentVariables,
} from '@willbooster/shared-lib-node/src';

import { type SharedArgs, sharedOptions } from '../sharedOptions.js';
import { prependNodeModulesBinToPath } from '../utils/binPath.js';
import { isCI } from '../utils/ci.js';

interface CommandEnvironment {
  cwd: string;
  env: NodeJS.ProcessEnv;
}

const standardWbEnvModes = new Set(['development', 'test', 'staging', 'production']);
const shutdownSignals = new Set<NodeJS.Signals>(['SIGINT', 'SIGTERM', 'SIGQUIT']);

export const dotenvCommand = defineCommand({
  name: 'dotenv',
  description: 'Load environment variables from fnox and run a command.',
  options: sharedOptions,
  optionsFirst: true,
  positionals: {
    args: { type: 'string', variadic: true, secret: true, description: 'Command to run with its arguments' },
  },
  async run(argv) {
    if (argv.args.length === 0) {
      console.error('Usage: wb dotenv -- <command> [args...]');
      process.exit(1);
    }
    if (argv.dryRun) {
      console.info(`Would run: ${argv.args.join(' ')}`);
      return;
    }
    const cwd = process.cwd();
    readAndApplyEnvironmentVariables(argv, cwd);
    await runCommandWithEnvironment(argv.args, { cwd, env: process.env });
  },
});

export async function runCommandWithEnvironment(command: string[], { cwd, env }: CommandEnvironment): Promise<void> {
  const berryBinFolderPath = env.BERRY_BIN_FOLDER;
  removeNpmAndYarnEnvironmentVariables(env);
  // Stripping yarn's environment also removes its temporary bin folder — the ONLY place
  // yarn Berry exposes dependency executables — so restore the project's own
  // node_modules/.bin directories to keep bare binary names resolvable. Plug'n'Play installs
  // create no node_modules at all; the temporary bin folder is then the sole source of
  // dependency executables, so restore it instead.
  // The temporary folder is deliberately NOT restored when .bin directories exist: it also
  // contains node/yarn shims, and a leaked node shim would violate wb's real-Node guarantee
  // for tools like cf/vinext. Child `yarn` invocations stay resolvable through the
  // launcher on the base PATH (mise/corepack), which every supported environment has —
  // nothing could have started `yarn run`/`wb dotenv` without it.
  if (!prependNodeModulesBinToPath(cwd, env) && berryBinFolderPath) {
    env.PATH = env.PATH ? `${berryBinFolderPath}:${env.PATH}` : berryBinFolderPath;
  }

  await new Promise<void>((resolve) => {
    const child = spawn(command[0]!, command.slice(1), {
      cwd,
      env,
      stdio: 'inherit',
    });
    const signalHandlers = new Map<NodeJS.Signals, () => void>();
    child.on('error', (error) => {
      // Not the whole error, which lists the arguments of the command and thereby its credentials.
      console.error(error.message);
      process.exit(1);
    });
    for (const signal of shutdownSignals) {
      const signalHandler = (): void => {
        child.kill(signal);
      };
      signalHandlers.set(signal, signalHandler);
      process.once(signal, signalHandler);
    }
    child.on('exit', (code, signal) => {
      for (const [shutdownSignal, signalHandler] of signalHandlers) {
        process.off(shutdownSignal, signalHandler);
      }
      if (signal) {
        // Re-raise even for forwarded shutdown signals so callers observe the conventional
        // signal exit status (e.g. 130 for SIGINT) instead of a misleading success.
        process.kill(process.pid, signal);
        return;
      }
      process.exitCode = code ?? 1;
      resolve();
    });
  });
}

function validateStandardWbEnv(value: string | undefined, fixTarget: string): void {
  if (!value || standardWbEnvModes.has(value)) {
    return;
  }
  console.error(
    `WB_ENV must be one of development, test, staging, or production, but is "${value}". Fix ${fixTarget}.`
  );
  process.exit(1);
}

// NOTE: `wb dotenv` deliberately skips Project.env's full validation: it is a generic runner also
// used before env sources exist (bootstrap) and must not fail fast for repositories that have not
// adopted the org env standard. A NON-EMPTY WB_ENV is still validated against the standard modes,
// though — a typo like `prodcution` would otherwise silently select the base (development) values.
function readAndApplyEnvironmentVariables(argv: SharedArgs, cwd: string): void {
  // The fnox `--profile` selector, defaulting to development like wb's main loader (`WB_ENV ||
  // NODE_ENV || 'development'`, see readEnvironmentVariables) so a repo keeping dev-only secrets
  // in `[profiles.development.secrets]` loads them when WB_ENV is unset instead of only the base
  // table. It additionally honors an explicit FNOX_PROFILE, because fnox honors it and `wb dotenv`
  // without WB_ENV is documented to as well.
  // NODE_ENV is read through the `runtimeEnv` alias, never as the `process.env.NODE_ENV` member
  // expression that the bundler inlines to 'production' (which would wrongly select production).
  const runtimeEnv = process.env;
  const selectedMode = argv.cascadeEnv ?? (argv.cascadeNodeEnv ? runtimeEnv.NODE_ENV || 'development' : undefined);
  const exportedWbEnv = runtimeEnv.WB_ENV;
  // Checked before applying the sources, because the selected profile can define WB_ENV and hide the conflict.
  if (selectedMode && standardWbEnvModes.has(selectedMode) && exportedWbEnv && exportedWbEnv !== selectedMode) {
    console.error(`WB_ENV is exported as "${exportedWbEnv}" although an option selects "${selectedMode}".`);
    process.exit(1);
  }
  // The mode is FORCED only by an option or an exported WB_ENV; it drives the forced-mode override
  // below and the validation at the end.
  const mode = selectedMode ?? (argv.autoCascadeEnv ? exportedWbEnv : undefined);
  const fnoxCascade =
    mode || (argv.autoCascadeEnv ? runtimeEnv.FNOX_PROFILE || runtimeEnv.NODE_ENV || 'development' : undefined);
  // fnox, here and in the child, would otherwise select an inherited profile by itself.
  if (selectedMode) process.env.FNOX_PROFILE = selectedMode;
  else if (!fnoxCascade) delete process.env.FNOX_PROFILE;
  // Values from a forced mode's own fnox profile win over variables inherited from the parent
  // shell — except on CI, where injected env vars must keep overriding committed values
  // (see https://github.com/WillBooster/shared/issues/930).
  const modeFileOverridesProcessEnv = !!mode && !isCI(process.env.CI);
  const [parsed] = readFnoxEnvironmentVariables(cwd, fnoxCascade, { modeFileOverridesProcessEnv });
  const envVars = expandEnv(parsed, process.env);
  // The wb start of an isolated instance already set its own port and origin, which outrank the
  // forced profile (see applyIsolatedInstancePort in src/utils/cloudflare.ts).
  const keptKeys = new Set(process.env.WB_ISOLATED_INSTANCE_PORT ? ['PORT', 'NEXT_PUBLIC_BASE_URL'] : []);
  for (const [key, value] of Object.entries(envVars)) {
    if (!isExported(key)) {
      process.env[key] = value;
      continue;
    }
    if (process.env[key] === value) continue;
    // A process.env-shadowed key reaches here only when the forced profile overrides it (see
    // readFnoxEnvironmentVariables); on CI such keys are never returned, so no branch is needed.
    if (modeFileOverridesProcessEnv && !keptKeys.has(key)) {
      console.warn(
        `Warning: ${key} in the "${mode}" mode's env sources overrides the value inherited from the parent environment because ${selectedMode ? 'an option selects it' : 'WB_ENV is explicitly set'}.`
      );
      process.env[key] = value;
    }
  }
  // Validate only AFTER applying the sources: both the captured exported mode (it selected the
  // profile) and the FINAL value the child will see — the fnox profile may define a broken WB_ENV
  // (e.g. `prodcution`), and a forced mode's profile may even override a VALID exported value.
  validateStandardWbEnv(exportedWbEnv, 'the exported variable');
  // Without the label, a wb command in the child would select the development values again.
  if (selectedMode && standardWbEnvModes.has(selectedMode)) process.env.WB_ENV ||= selectedMode;
  validateStandardWbEnv(process.env.WB_ENV, 'the env source or the exported variable');
  // The selected environment is what an env source silently resolving WB_ENV to a DIFFERENT value
  // must agree with, else the child runs labeled one environment while carrying another's secrets.
  // Only a STANDARD cascade is enforced (mirroring Project.completeAndValidateWbEnv): a custom
  // selector such as `NODE_ENV=qa` legitimately selects the `qa` profile while WB_ENV stays a
  // standard mode.
  if (process.env.WB_ENV && fnoxCascade && standardWbEnvModes.has(fnoxCascade) && process.env.WB_ENV !== fnoxCascade) {
    console.error(
      `WB_ENV resolves to "${process.env.WB_ENV}" although the "${fnoxCascade}" environment was selected. ` +
        `Fix the WB_ENV defined in the env sources.`
    );
    process.exit(1);
  }
}
