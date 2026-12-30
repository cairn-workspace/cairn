import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type {
  CredentialStore,
  InstallationProbeOptions,
  InstallationSnapshot,
} from '@botiverse/oar';
import { OAR_MANAGED_HARNESSES, type OarManagedHarnessRuntime } from '@cairn/shared';
import { nodeExecPath } from '@cairn/shared/node-exec-path';
import { readCodebuddyAccountUsage } from '../usage/codebuddy-usage.js';
import {
  cleanupNewEmptyAntigravityBrainDirs,
  snapshotAntigravityBrainDirs,
} from './acp/antigravity-brain-cleanup.js';
import { probeSafeEnv } from './probe-env.js';
import {
  antigravityRuntime,
  bubRuntime,
  claudeRuntime,
  codebuddyRuntime,
  codexRuntime,
  createPiRuntime,
  cursorRuntime,
  devinRuntime,
  dimRuntime,
  dshRuntime,
  factoryRuntime,
  fxRuntime,
  grokRuntime,
  kimiRuntime,
  minimaxCodeRuntime,
  museRuntime,
  oiRuntime,
  opencodeRuntime,
  type PiRuntimeOptions,
  qoderRuntime,
  qwenRuntime,
  type Runtime,
  vibeRuntime,
} from './runtimes.js';

type StaticHarnessRuntime = Exclude<OarManagedHarnessRuntime, 'pi'>;

export const OAR_CREDENTIAL_STORE_PATCHES: Readonly<
  Partial<Record<StaticHarnessRuntime, readonly CredentialStore[]>>
> = Object.freeze({
  antigravity: Object.freeze([
    Object.freeze({
      kind: 'file' as const,
      directoryEnv: 'GEMINI_HOME',
      defaultDirectory: '.gemini',
      path: 'antigravity-cli/antigravity-oauth-token',
    }),
  ]),
});

function withCredentialStorePatch(id: StaticHarnessRuntime, runtime: Runtime): Runtime {
  const stores = OAR_CREDENTIAL_STORE_PATCHES[id];
  if (stores === undefined) return runtime;
  return {
    ...runtime,
    credentials: {
      ...runtime.credentials,
      stores,
    },
  };
}

/**
 * `agy` non-ACP queries (`models`, `/usage`) resolve token storage relative to `HOME`, not
 * `GEMINI_HOME`. Only an explicit isolated `HOME` gets file-token enforcement; a host `HOME`
 * query keeps its native keychain behavior so Terminal keychain logins stay readable.
 */
function antigravityIsolatedHome(
  env: Readonly<Record<string, unknown>> | undefined,
): string | undefined {
  if (env === undefined) return undefined;
  const key = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
  const raw = env[key];
  if (typeof raw !== 'string' || raw.trim() === '') return undefined;
  const candidate = resolve(raw.trim());
  const hostHome = resolve(homedir());
  if (process.platform === 'win32') {
    return candidate.toLowerCase() === hostHome.toLowerCase() ? undefined : candidate;
  }
  return candidate === hostHome ? undefined : candidate;
}

/**
 * Checks only `<HOME>/.gemini/antigravity-cli/antigravity-oauth-token` with a non-empty
 * `token.refresh_token` — the exact file `agy` reads under `force=1` (not `-unified`, and not
 * `expiry`, since an expired access token still refreshes from `refresh_token`). Missing or
 * invalid local tokens otherwise send `agy -p /usage` into a 60s interactive OAuth wait.
 */
function antigravityLocalRefreshTokenExists(home: string): boolean {
  const tokenPath = join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
  let raw: string;
  try {
    raw = readFileSync(tokenPath, 'utf8');
  } catch {
    return false;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || !('token' in parsed)) return false;
    const token: unknown = parsed.token;
    if (token === null || typeof token !== 'object' || !('refresh_token' in token)) return false;
    const refreshToken: unknown = token.refresh_token;
    return typeof refreshToken === 'string' && refreshToken.trim() !== '';
  } catch {
    return false;
  }
}

function withAntigravityFileTokenQueries(runtime: Runtime): Runtime {
  const baseAccountUsage = runtime.accountUsage;
  const baseAuthStatus = runtime.authStatus;
  const baseListModels = runtime.listModels;

  const accountUsage: Runtime['accountUsage'] = baseAccountUsage
    ? async (installation, options) => {
        const home = antigravityIsolatedHome(options?.env);
        if (home === undefined) return baseAccountUsage(installation, options);
        const env = { ...options?.env, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' };
        if (!antigravityLocalRefreshTokenExists(home)) {
          return { kind: 'reauth_required', reason: 'not_authenticated' };
        }
        return baseAccountUsage(installation, { ...options, env });
      }
    : undefined;

  const wrappedAuthStatus: Runtime['authStatus'] = baseAuthStatus
    ? async (installation, options) => {
        const home = antigravityIsolatedHome(options?.env);
        if (home === undefined) return baseAuthStatus(installation, options);
        if (!antigravityLocalRefreshTokenExists(home)) {
          return { kind: 'logged_out', source: 'local-token-file' };
        }
        const env = { ...options?.env, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' };
        return baseAuthStatus(installation, { ...options, env });
      }
    : undefined;
  const authStatus =
    baseAuthStatus !== undefined && wrappedAuthStatus !== undefined
      ? Object.assign(wrappedAuthStatus, baseAuthStatus)
      : undefined;

  const listModels: Runtime['listModels'] = baseListModels
    ? async (installation, options) => {
        const home = antigravityIsolatedHome(options?.env);
        const env =
          home !== undefined
            ? { ...options?.env, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' }
            : options?.env;
        const brainEnv = env as Readonly<Record<string, string | undefined>> | undefined;
        const brainBefore = snapshotAntigravityBrainDirs(brainEnv);
        try {
          return await baseListModels(
            installation,
            env !== undefined ? { ...options, env } : options,
          );
        } finally {
          cleanupNewEmptyAntigravityBrainDirs(brainEnv, brainBefore);
        }
      }
    : undefined;

  return {
    ...runtime,
    ...(accountUsage !== undefined ? { accountUsage } : {}),
    ...(authStatus !== undefined ? { authStatus } : {}),
    ...(listModels !== undefined ? { listModels } : {}),
  };
}

export const antigravityPerAccountRuntime: Runtime = withAntigravityFileTokenQueries(
  withCredentialStorePatch('antigravity', antigravityRuntime),
);

const execFileAsync = promisify(execFile);
const CODEBUDDY_SEMVER_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

async function probeCodebuddyVersionFallback(
  command: string,
  env: Record<string, string>,
  timeoutMs?: number,
): Promise<InstallationSnapshot | null> {
  try {
    const { stdout } = await execFileAsync(command, ['--version'], {
      env,
      timeout: Math.min(timeoutMs ?? 10_000, 10_000),
      windowsHide: true,
    });
    const firstLine = stdout.trim().split(/\r?\n/u)[0]?.trim() ?? '';
    if (!CODEBUDDY_SEMVER_RE.test(firstLine)) return null;
    return {
      kind: 'available',
      via: 'executable',
      command,
      version: firstLine,
    };
  } catch {
    return null;
  }
}

function mergeProbeEnv(
  overlay?: Readonly<Record<string, string | null>>,
): Record<string, string | undefined> {
  const merged: Record<string, string | undefined> = { ...process.env };
  if (overlay !== undefined) {
    for (const [key, value] of Object.entries(overlay)) {
      if (value === null) {
        delete merged[key];
      } else {
        merged[key] = value;
      }
    }
  }
  return merged;
}

async function probeCodebuddyInstallation(
  options?: InstallationProbeOptions,
): Promise<InstallationSnapshot> {
  const safeEnv = probeSafeEnv('codebuddy', mergeProbeEnv(options?.env));
  const probeOptions: InstallationProbeOptions = {
    ...(options ?? {}),
    env: safeEnv,
  };
  const snapshot = await codebuddyRuntime.installation(probeOptions);
  if (
    snapshot.kind === 'unsupported' &&
    snapshot.code === 'readiness_failed' &&
    snapshot.via === 'executable' &&
    typeof snapshot.command === 'string' &&
    snapshot.command.length > 0
  ) {
    const fallback = await probeCodebuddyVersionFallback(
      snapshot.command,
      safeEnv,
      options?.timeoutMs,
    );
    if (fallback !== null) return fallback;
  }
  return snapshot;
}

const codebuddyWithUsageRuntime: Runtime = {
  ...codebuddyRuntime,
  installation: probeCodebuddyInstallation,
  accountUsage: readCodebuddyAccountUsage,
};

const STATIC_HARNESS_RUNTIMES: Readonly<Record<StaticHarnessRuntime, Runtime>> = Object.freeze({
  antigravity: antigravityPerAccountRuntime,
  bub: bubRuntime,
  claude: claudeRuntime,
  codebuddy: codebuddyWithUsageRuntime,
  codex: codexRuntime,
  cursor: cursorRuntime,
  devin: devinRuntime,
  dim: dimRuntime,
  dsh: dshRuntime,
  factory: factoryRuntime,
  fx: fxRuntime,
  grok: grokRuntime,
  kimi: kimiRuntime,
  'minimax-code': minimaxCodeRuntime,
  muse: museRuntime,
  oi: oiRuntime,
  opencode: opencodeRuntime,
  qoder: qoderRuntime,
  qwen: qwenRuntime,
  vibe: vibeRuntime,
});

export const OAR_HARNESS_RUNTIME_IDS: readonly OarManagedHarnessRuntime[] = Object.freeze(
  OAR_MANAGED_HARNESSES.map((descriptor) => descriptor.id as OarManagedHarnessRuntime),
);

const HARNESS_ID_SET: ReadonlySet<string> = new Set(OAR_HARNESS_RUNTIME_IDS);

export function isOarHarnessRuntimeId(value: string): value is OarManagedHarnessRuntime {
  return HARNESS_ID_SET.has(value);
}

export function resolveDefaultPiRuntime(
  entryDir = dirname(fileURLToPath(import.meta.url)),
  options: Omit<PiRuntimeOptions, 'execution' | 'command' | 'args'> = {},
): Runtime {
  const siblingPiRpcEntry = join(entryDir, 'pi-rpc-entry.mjs');
  return existsSync(siblingPiRpcEntry)
    ? createPiRuntime({
        ...options,
        execution: 'subprocess',
        command: nodeExecPath(),
        args: [siblingPiRpcEntry],
      } as PiRuntimeOptions)
    : createPiRuntime({ ...options, execution: 'subprocess' } as PiRuntimeOptions);
}

export interface OarHarnessRuntimeOverrides<R = Runtime> {
  readonly piRuntime?: R;
  readonly runtimes?: Readonly<Partial<Record<OarManagedHarnessRuntime, R>>>;
}

export function resolveOarHarnessRuntime(
  runtime: OarManagedHarnessRuntime,
  opts?: OarHarnessRuntimeOverrides,
): Runtime {
  const override = opts?.runtimes?.[runtime];
  if (override !== undefined) return override;
  if (runtime === 'pi') return opts?.piRuntime ?? resolveDefaultPiRuntime();
  return STATIC_HARNESS_RUNTIMES[runtime];
}

export interface OarHarnessRegistry {
  get(runtime: OarManagedHarnessRuntime): Runtime;
  has(runtime: string): runtime is OarManagedHarnessRuntime;
  list(): readonly OarManagedHarnessRuntime[];
}

export function createOarHarnessRegistry(
  options: {
    readonly piRuntime?: Runtime;
    readonly overrides?: Readonly<Partial<Record<OarManagedHarnessRuntime, Runtime>>>;
  } = {},
): OarHarnessRegistry {
  const resolved = new Map<OarManagedHarnessRuntime, Runtime>();
  const overrides = {
    ...(options.piRuntime !== undefined ? { piRuntime: options.piRuntime } : {}),
    ...(options.overrides !== undefined ? { runtimes: options.overrides } : {}),
  };
  return {
    get(runtime) {
      const cached = resolved.get(runtime);
      if (cached !== undefined) return cached;
      const next = resolveOarHarnessRuntime(runtime, overrides);
      resolved.set(runtime, next);
      return next;
    },
    has(runtime): runtime is OarManagedHarnessRuntime {
      return isOarHarnessRuntimeId(runtime);
    },
    list() {
      return OAR_HARNESS_RUNTIME_IDS;
    },
  };
}
