import { delimiter, posix, win32 } from 'node:path';
import { shellEnv } from 'shell-env';

export const SHELL_ENV_RESOLVED_VAR = 'CAIRN_SHELL_ENV_RESOLVED';
export const LOGIN_SHELL_TIMEOUT_MS = 5_000;

export const LOGIN_SHELL_ENV_NAMES = [
  'PATH',
  'ANDROID_HOME',
  'ANDROID_SDK_ROOT',
  'DBUS_SESSION_BUS_ADDRESS',
  'DISPLAY',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'SSH_AUTH_SOCK',
  'HOMEBREW_PREFIX',
  'HOMEBREW_CELLAR',
  'HOMEBREW_REPOSITORY',
  'XDG_CONFIG_HOME',
  'XDG_CURRENT_DESKTOP',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
  'XDG_RUNTIME_DIR',
  'XDG_SESSION_DESKTOP',
  'XDG_SESSION_TYPE',
  'WAYLAND_DISPLAY',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  '__MISE_DIFF',
  'MISE_DATA_DIR',
  'MISE_CONFIG_DIR',
  'MISE_CACHE_DIR',
  'FNM_DIR',
  'FNM_MULTISHELL_PATH',
  'NVM_DIR',
  'VOLTA_HOME',
  'PNPM_HOME',
  'JAVA_HOME',
  'GOPATH',
  'CARGO_HOME',
  'RUSTUP_HOME',
  'PYENV_ROOT',
  'RBENV_ROOT',
  'ASDF_DIR',
  'ASDF_DATA_DIR',
  'SDKMAN_DIR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
] as const;

const LOGIN_SHELL_ENV_SET = new Set<string>(LOGIN_SHELL_ENV_NAMES);

export type ShellEnvironmentPatch = Record<string, string>;
export type WorkerEnvironmentOverlay = Record<string, string | null>;

export interface ShellDiscoveryResult {
  patch: ShellEnvironmentPatch;
  prepared: boolean;
  fromUserShell: boolean;
  fromCache: boolean;
  refreshPromise?: Promise<ShellDiscoveryResult>;
}

export interface DiscoverShellEnvironmentOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDirectory?: string;
  cachePath?: string;
  userShell?: string;
  timeoutMs?: number;
  loadShellEnv?: (shell?: string) => Promise<Readonly<Record<string, string>>>;
  runCommand?: unknown;
  onWarn?: (message: string) => void;
  onRefresh?: (result: ShellDiscoveryResult) => void;
}

export interface ApplyLoginShellEnvOptions extends DiscoverShellEnvironmentOptions {
  onlyWhenNonTty?: boolean;
  isTty?: boolean;
}

function mergePath(first: string | undefined, second: string | undefined, sep: string): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of [first, second]) {
    if (!raw) continue;
    for (const part of raw.split(sep)) {
      if (!part || seen.has(part)) continue;
      seen.add(part);
      out.push(part);
    }
  }
  return out.join(sep);
}

function stripAppImagePrefix(
  pathValue: string | undefined,
  appDir: string | undefined,
): string | undefined {
  if (!pathValue || !appDir) return pathValue;
  return pathValue
    .split(':')
    .filter((entry) => entry && !entry.startsWith(appDir))
    .join(':');
}

export function stripStaleOverlayPath(
  pathValue: string | undefined,
  sep: string = delimiter,
): string | undefined {
  if (!pathValue) return pathValue;
  return pathValue
    .split(sep)
    .filter((entry) => {
      if (!entry) return false;
      return !entry.split(/[\\/]/).some((seg) => seg.startsWith('cairn-overlay-'));
    })
    .join(sep);
}

export function applyShellEnvironment(
  env: NodeJS.ProcessEnv,
  patch: ShellEnvironmentPatch,
  platform: NodeJS.Platform = process.platform,
): void {
  for (const [key, value] of Object.entries(patch)) {
    if (key === 'PATH' && platform === 'win32') {
      for (const existing of Object.keys(env)) {
        if (existing.toUpperCase() === 'PATH') delete env[existing];
      }
      env.PATH = value;
    } else {
      env[key] = value;
    }
  }
}

export async function discoverShellEnvironment(
  options: DiscoverShellEnvironmentOptions = {},
): Promise<ShellDiscoveryResult> {
  const inherited = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  if (platform !== 'darwin' && platform !== 'linux' && platform !== 'win32') {
    return { patch: {}, prepared: false, fromUserShell: false, fromCache: false };
  }
  if (platform === 'win32') {
    return { patch: {}, prepared: true, fromUserShell: false, fromCache: false };
  }
  if (options.runCommand !== undefined && options.loadShellEnv === undefined) {
    return { patch: {}, prepared: false, fromUserShell: false, fromCache: false };
  }
  try {
    const timeoutMs = options.timeoutMs ?? LOGIN_SHELL_TIMEOUT_MS;
    const loader = (options.loadShellEnv ?? shellEnv)(options.userShell);
    const resolved = await new Promise<Readonly<Record<string, string>>>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`login shell env timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      loader.then(
        (res) => {
          clearTimeout(timer);
          resolve(res);
        },
        (err) => {
          clearTimeout(timer);
          reject(err);
        },
      );
    });
    const patch: ShellEnvironmentPatch = {};
    const appDir = inherited.APPIMAGE ? inherited.APPDIR : undefined;
    for (const [key, value] of Object.entries(resolved)) {
      if (!LOGIN_SHELL_ENV_SET.has(key) || typeof value !== 'string' || value.length === 0)
        continue;
      if (key === 'PATH') {
        const cleaned = stripStaleOverlayPath(stripAppImagePrefix(value, appDir), posix.delimiter);
        const inheritedClean = stripStaleOverlayPath(
          stripAppImagePrefix(inherited.PATH, appDir),
          posix.delimiter,
        );
        const merged = mergePath(cleaned, inheritedClean, posix.delimiter);
        if (merged) patch.PATH = merged;
      } else if (inherited[key] === undefined || inherited[key] === '') {
        patch[key] = value;
      }
    }
    return { patch, prepared: true, fromUserShell: true, fromCache: false };
  } catch (error) {
    options.onWarn?.(
      `Failed to discover login shell environment: ${error instanceof Error ? error.message : String(error)}`,
    );
    return { patch: {}, prepared: false, fromUserShell: false, fromCache: false };
  }
}

export function readEnvValue(
  env: Readonly<Record<string, string | null | undefined>>,
  key: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const direct = env[key];
  if (typeof direct === 'string') return direct;
  if (platform !== 'win32') return undefined;
  const upper = key.toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === 'string' && k.toUpperCase() === upper) return v;
  }
  return undefined;
}

export function hasEnvKey(
  env: Readonly<Record<string, string | null | undefined>>,
  key: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return readEnvValue(env, key, platform) !== undefined;
}

export async function applyLoginShellEnv(
  options: ApplyLoginShellEnvOptions = {},
): Promise<boolean> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const pathDelim = platform === 'win32' ? win32.delimiter : posix.delimiter;
  if (platform === 'win32') {
    const pathKeys = Object.keys(env).filter(
      (key) => key.toUpperCase() === 'PATH' && typeof env[key] === 'string',
    );
    if (pathKeys.length > 0) {
      const rawPath = typeof env.PATH === 'string' ? env.PATH : (env[pathKeys[0] ?? 'PATH'] ?? '');
      const cleaned = stripStaleOverlayPath(rawPath, pathDelim) ?? '';
      for (const key of pathKeys) {
        delete env[key];
      }
      env.PATH = cleaned;
    }
  } else if (typeof env.PATH === 'string') {
    env.PATH = stripStaleOverlayPath(env.PATH, pathDelim) ?? '';
  }
  if (platform !== 'darwin' && platform !== 'linux' && platform !== 'win32') return false;
  if (env[SHELL_ENV_RESOLVED_VAR] === '1') return false;
  const isTty = options.isTty ?? Boolean(process.stdin.isTTY || process.stdout.isTTY);
  if (options.onlyWhenNonTty === true && isTty) {
    env[SHELL_ENV_RESOLVED_VAR] = '1';
    return false;
  }
  const discovery = await discoverShellEnvironment({ ...options, env, platform });
  applyShellEnvironment(env, discovery.patch, platform);
  env[SHELL_ENV_RESOLVED_VAR] = '1';
  return true;
}

import { isReservedSecretEnvName } from '../protocol/secret.js';

const PRESERVED_WORKER_ENV_NAMES = new Set(['OAR_SUBAGENT_DEPTH', 'SSH_AUTH_SOCK']);

const RUNNER_OWNED_WORKER_ENV_NAMES: ReadonlySet<string> = new Set([
  'CAIRN_GIT_CRED_PROTOCOL',
  'CAIRN_GIT_CRED_HOST',
  'CAIRN_GIT_CRED_USERNAME',
  'CAIRN_GIT_CRED_FILE',
  'CAIRN_TASK_TITLE',
  'CAIRN_HELPER_DEPTH',
  'CAIRN_PARENT_SESSION_ID',
  'CAIRN_SHARED_READONLY_HELPER',
  'CAIRN_PORT_BASE',
  'CAIRN_PORT_END',
  'CAIRN_PORT_RANGE',
]);

const STRIPPED_WORKER_ENV_NAMES = new Set([
  'CLAUDECODE',
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'PWD',
  'OLDPWD',
  'INIT_CWD',
  'PNPM_SCRIPT_SRC_DIR',
  'npm_config_local_prefix',
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_PREFIX',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
]);

function isStrippedHostEnvKey(key: string): boolean {
  if (PRESERVED_WORKER_ENV_NAMES.has(key)) return false;
  return (
    key.startsWith('CAIRN_') ||
    key.startsWith('OTEL_') ||
    key.startsWith('npm_package_') ||
    key.startsWith('npm_lifecycle_') ||
    STRIPPED_WORKER_ENV_NAMES.has(key)
  );
}

/**
 * Builds an `@botiverse/oar` `SessionOptions.env` overlay from `hostEnv`.
 * Emits `{ [key]: null }` tombstones for stripped host keys so OAR unsets them
 * in the child process instead of inheriting them from `process.env`, while
 * preserving `OAR_SUBAGENT_DEPTH` and `SSH_AUTH_SOCK` and applying `extraEnv`.
 */
export function sanitizeWorkerEnvironment(
  hostEnv: Readonly<Record<string, string | undefined>> = process.env,
  extraEnv?: Readonly<Record<string, string | null | undefined>>,
): WorkerEnvironmentOverlay {
  const overlay: WorkerEnvironmentOverlay = {};
  for (const [key, value] of Object.entries(hostEnv)) {
    if (value !== undefined && isStrippedHostEnvKey(key)) {
      overlay[key] = null;
    }
  }
  if (extraEnv !== undefined) {
    for (const [key, value] of Object.entries(extraEnv)) {
      if (
        value === undefined ||
        (isReservedSecretEnvName(key) && !RUNNER_OWNED_WORKER_ENV_NAMES.has(key))
      ) {
        continue;
      }
      overlay[key] = value;
    }
  }
  return overlay;
}
