import { execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, win32 } from 'node:path';
import { promisify } from 'node:util';
import type {
  InstallationSnapshot,
  InstallOptions,
  InstallPlan,
  InstallResult,
  Runtime,
  UpgradeOptions,
  UpgradeResult,
} from '@botiverse/oar';
import {
  OAR_HARNESS_CATALOG,
  OAR_MANAGED_HARNESSES,
  type OarManagedHarnessRuntime,
  type OarRuntimeAuthState,
  type OarRuntimeInstallState,
  type OarRuntimeInventoryEntry,
  type OarRuntimeModel,
  redactText,
  THINKING_LEVELS,
  type ThinkingLevel,
} from '@cairn/shared';
import { readEnvValue } from '@cairn/shared/shell-env';
import { resolveOarHarnessRuntime } from './harness-registry.js';
import { probeOpencodeProviderAuth } from './provider-auth.js';
import { singleFlightRuntimeProbe } from './runtime-probe-singleflight.js';

const execFileAsync = promisify(execFile);
const DEFAULT_PROBE_TIMEOUT_MS = 10_000;
const DEFAULT_WIN32_PROBE_TIMEOUT_MS = 20_000;
const XATTR_TIMEOUT_MS = 5_000;
const NO_QUARANTINE_FLAG = '--no-quarantine';

export function defaultRuntimeProbeTimeoutMs(platform: NodeJS.Platform = process.platform): number {
  return platform === 'win32' ? DEFAULT_WIN32_PROBE_TIMEOUT_MS : DEFAULT_PROBE_TIMEOUT_MS;
}

function toEnvRecord(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'string') out[key] = value;
  }
  return out;
}

export function ensureMacOsNoQuarantineEnv(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform !== 'darwin') return env.HOMEBREW_CASK_OPTS;
  const tokens = (env.HOMEBREW_CASK_OPTS ?? '')
    .trim()
    .split(/\s+/)
    .filter((token) => token !== '');
  if (!tokens.includes(NO_QUARANTINE_FLAG)) {
    tokens.push(NO_QUARANTINE_FLAG);
  }
  const next = tokens.join(' ');
  env.HOMEBREW_CASK_OPTS = next;
  return next;
}

function caskroomRootOf(resolvedPath: string): string | null {
  const normalized = resolvedPath.replaceAll('\\', '/');
  const marker = '/Caskroom/';
  const idx = normalized.indexOf(marker);
  if (idx < 0) return null;
  const after = normalized.slice(idx + marker.length);
  const caskName = after.split('/')[0];
  if (!caskName) return null;
  return normalized.slice(0, idx + marker.length + caskName.length);
}

export interface CollectMacOsQuarantineTargetsOptions {
  readonly snapshot?: InstallationSnapshot;
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly exists?: (targetPath: string) => boolean;
  readonly realpath?: (targetPath: string) => string;
}

export function collectMacOsQuarantineTargets(
  runtime: OarManagedHarnessRuntime,
  opts: CollectMacOsQuarantineTargetsOptions = {},
): string[] {
  const env = opts.env ?? process.env;
  const home = opts.homeDir ?? homedir();
  const exists = opts.exists ?? existsSync;
  const realpath = opts.realpath ?? realpathSync;
  const pathDirs = (env.PATH ?? '').split(delimiter).filter((entry) => entry !== '');
  const searchDirs = Array.from(
    new Set([
      ...pathDirs,
      '/opt/homebrew/bin',
      '/usr/local/bin',
      join(home, '.local', 'bin'),
      join(home, '.cairn', 'runtimes', runtime, 'current', 'bin'),
    ]),
  );

  const candidates = new Set<string>();
  const addCommand = (cmd: string | null | undefined) => {
    if (!cmd) return;
    if (isAbsolute(cmd)) {
      if (exists(cmd)) candidates.add(cmd);
      return;
    }
    for (const dir of searchDirs) {
      const candidate = join(dir, cmd);
      if (exists(candidate)) candidates.add(candidate);
    }
  };

  if (
    opts.snapshot?.kind === 'available' &&
    'command' in opts.snapshot &&
    typeof opts.snapshot.command === 'string'
  ) {
    addCommand(opts.snapshot.command);
  }
  addCommand(OAR_HARNESS_CATALOG[runtime]?.cliCommand);

  const expanded = new Set<string>();
  for (const target of candidates) {
    expanded.add(target);
    try {
      const resolved = realpath(target);
      if (resolved) {
        expanded.add(resolved);
        const caskRoot = caskroomRootOf(resolved);
        if (caskRoot !== null && exists(caskRoot)) {
          expanded.add(caskRoot);
        }
      }
    } catch {}
  }
  return Array.from(expanded);
}

export interface StripMacOsQuarantineOptions {
  readonly platform?: NodeJS.Platform;
  readonly timeoutMs?: number;
  readonly runXattr?: (target: string) => Promise<void> | void;
}

export async function stripMacOsQuarantine(
  targets: readonly string[],
  opts: StripMacOsQuarantineOptions = {},
): Promise<string[]> {
  if ((opts.platform ?? process.platform) !== 'darwin' || targets.length === 0) {
    return [];
  }
  const unique = Array.from(new Set(targets.filter((target) => target.trim() !== '')));
  const timeout = opts.timeoutMs ?? XATTR_TIMEOUT_MS;
  const runXattr =
    opts.runXattr ??
    (async (target: string) => {
      await execFileAsync('xattr', ['-dr', 'com.apple.quarantine', target], {
        timeout,
        maxBuffer: 256 * 1024,
      });
    });

  const cleared: string[] = [];
  for (const target of unique) {
    try {
      await runXattr(target);
      cleared.push(target);
    } catch {}
  }
  return cleared;
}

export interface EnsureStandardCliPathsOptions {
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
}

export function ensureStandardCliPathsInEnv(
  env: NodeJS.ProcessEnv = process.env,
  opts?: EnsureStandardCliPathsOptions,
): string {
  const platform = opts?.platform ?? process.platform;
  const homeDir =
    opts?.homeDir ??
    (platform === 'win32'
      ? readEnvValue(env, 'USERPROFILE', 'win32')?.trim() || homedir()
      : homedir());
  if (platform === 'win32') {
    const pathKeys = Object.keys(env).filter(
      (key) => key.toUpperCase() === 'PATH' && typeof env[key] === 'string',
    );
    const rawPath = typeof env.PATH === 'string' ? env.PATH : (env[pathKeys[0] ?? 'PATH'] ?? '');
    const current = rawPath.split(';').filter((entry) => entry !== '');
    const seen = new Set(current.map((entry) => entry.toLowerCase()));
    const winEnv = (key: string) => readEnvValue(env, key, 'win32')?.trim() || undefined;
    const extras: string[] = [];
    const appData = winEnv('APPDATA');
    const pnpmHome = winEnv('PNPM_HOME');
    const localAppData = winEnv('LOCALAPPDATA');
    const voltaHome = winEnv('VOLTA_HOME');
    const programFiles = winEnv('ProgramFiles');
    if (appData) extras.push(win32.join(appData, 'npm'));
    if (pnpmHome) extras.push(pnpmHome);
    if (localAppData) {
      extras.push(
        win32.join(localAppData, 'pnpm'),
        win32.join(localAppData, 'Volta', 'bin'),
        win32.join(localAppData, 'Yarn', 'bin'),
        win32.join(localAppData, 'Programs', 'nodejs'),
      );
    }
    if (voltaHome) extras.push(win32.join(voltaHome, 'bin'));
    extras.push(
      win32.join(homeDir, '.local', 'bin'),
      win32.join(homeDir, 'scoop', 'shims'),
      win32.join(homeDir, '.bun', 'bin'),
    );
    if (programFiles) extras.push(win32.join(programFiles, 'nodejs'));
    for (const dir of extras) {
      const normalized = dir.toLowerCase();
      if (!seen.has(normalized)) {
        current.push(dir);
        seen.add(normalized);
      }
    }
    const nextPath = current.join(';');
    for (const key of pathKeys) {
      delete env[key];
    }
    env.PATH = nextPath;
    return nextPath;
  }

  const current = (env.PATH ?? '').split(delimiter).filter((entry) => entry !== '');
  const seen = new Set(current);
  const extras = [
    '/home/linuxbrew/.linuxbrew/bin',
    '/opt/homebrew/bin',
    '/usr/local/bin',
    join(homeDir, '.local', 'bin'),
  ];
  for (const dir of extras) {
    if (!seen.has(dir)) {
      current.push(dir);
      seen.add(dir);
    }
  }
  const nextPath = current.join(delimiter);
  env.PATH = nextPath;
  return nextPath;
}
const MAX_VERSION_LEN = 64;
const MAX_REASON_LEN = 400;
const MAX_ACCOUNT_LEN = 200;
const MAX_MODELS = 200;

export interface ManagedRuntimeRegistryOverrides {
  readonly piRuntime?: ManagedRuntimeLike;
  readonly runtimes?: Readonly<Partial<Record<OarManagedHarnessRuntime, ManagedRuntimeLike>>>;
}

export interface ProbeManagedRuntimeOptions extends ManagedRuntimeRegistryOverrides {
  readonly timeoutMs?: number;
  readonly now?: () => number;
  readonly includeModels?: boolean;
  readonly forceRefresh?: boolean;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly envForRuntime?: (
    runtime: OarManagedHarnessRuntime,
  ) => Record<string, string> | undefined;
}

export interface InstallManagedRuntimeOptions extends ManagedRuntimeRegistryOverrides {
  readonly line?: string;
  readonly installOptions?: InstallOptions;
  readonly timeoutMs?: number;
  readonly now?: () => number;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly runXattr?: (target: string) => Promise<void> | void;
}

export interface ManagedRuntimeInstallOutcome {
  readonly ok: boolean;
  readonly runtime: OarManagedHarnessRuntime;
  readonly action: 'installed' | 'updated' | 'already_available' | 'unsupported' | 'failed';
  readonly before: OarRuntimeInventoryEntry;
  readonly after: OarRuntimeInventoryEntry;
  readonly plan?: InstallPlan;
  readonly result?: InstallResult | UpgradeResult;
  readonly error?: string;
}

export type ManagedRuntimeLike = Pick<Runtime, 'id' | 'installation'> &
  Partial<
    Pick<Runtime, 'install' | 'installPlan' | 'upgrade' | 'authStatus' | 'listModels' | 'session'>
  >;

function scrubReason(text: string): string {
  return redactText(text).trim().slice(0, MAX_REASON_LEN);
}

function boundedVersion(version: string | undefined): string | undefined {
  if (version === undefined) return undefined;
  const trimmed = version.trim().slice(0, MAX_VERSION_LEN);
  return trimmed === '' ? undefined : trimmed;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.catch(() => fallback),
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function mapThinkingLevels(levels: readonly string[] | undefined): ThinkingLevel[] | undefined {
  if (levels === undefined || levels.length === 0) return undefined;
  const out: ThinkingLevel[] = [];
  const seen = new Set<ThinkingLevel>();
  for (const level of levels) {
    if ((THINKING_LEVELS as readonly string[]).includes(level)) {
      const typed = level as ThinkingLevel;
      if (!seen.has(typed)) {
        seen.add(typed);
        out.push(typed);
      }
    }
  }
  return out.length > 0 ? out : undefined;
}

export function getManagedOarRuntime(
  runtime: OarManagedHarnessRuntime,
  opts?: ManagedRuntimeRegistryOverrides,
): ManagedRuntimeLike {
  const override = opts?.runtimes?.[runtime] ?? (runtime === 'pi' ? opts?.piRuntime : undefined);
  return override ?? resolveOarHarnessRuntime(runtime);
}

function snapshotInstallState(snapshot: InstallationSnapshot | undefined): {
  installState: OarRuntimeInstallState;
  version?: string;
  reason?: string;
} {
  if (snapshot === undefined) {
    return { installState: 'failed', reason: 'installation probe timed out' };
  }
  if (snapshot.kind === 'available') {
    const version = 'version' in snapshot ? boundedVersion(snapshot.version) : undefined;
    return {
      installState: 'available',
      ...(version !== undefined ? { version } : {}),
    };
  }
  if (snapshot.kind === 'not_found') {
    return {
      installState: 'not_found',
    };
  }
  const reason =
    'reason' in snapshot && typeof snapshot.reason === 'string'
      ? scrubReason(snapshot.reason)
      : undefined;
  return {
    installState: 'unsupported',
    ...(reason !== undefined ? { reason } : {}),
  };
}

export async function probeManagedRuntime(
  runtime: OarManagedHarnessRuntime,
  opts?: ProbeManagedRuntimeOptions,
): Promise<OarRuntimeInventoryEntry> {
  const env = opts?.env ?? process.env;
  const platform = opts?.platform ?? process.platform;
  ensureStandardCliPathsInEnv(env, { platform });
  const rt = getManagedOarRuntime(runtime, opts);
  const timeoutMs = opts?.timeoutMs ?? defaultRuntimeProbeTimeoutMs(platform);
  const now = opts?.now ?? (() => Date.now());
  const installable = typeof rt.install === 'function' || typeof rt.upgrade === 'function';

  const forceRefresh = opts?.forceRefresh === true;
  const installFn = rt.installation;
  const customEnv = opts?.env !== undefined ? toEnvRecord(opts.env) : undefined;
  const installScopeKey = customEnv !== undefined ? 'env:custom' : undefined;
  const snapshot =
    typeof installFn === 'function'
      ? await withTimeout<InstallationSnapshot | undefined>(
          singleFlightRuntimeProbe(
            rt,
            'installation',
            () =>
              installFn.call(rt, {
                timeoutMs,
                ...(customEnv !== undefined ? { env: customEnv } : {}),
              }),
            {
              forceRefresh: forceRefresh || customEnv !== undefined,
              ...(installScopeKey !== undefined ? { scopeKey: installScopeKey } : {}),
            },
          ),
          timeoutMs,
          undefined,
        )
      : undefined;
  const { installState, version, reason } = snapshotInstallState(snapshot);

  const isolatedEnv = opts?.envForRuntime?.(runtime);
  const effectiveEnv = isolatedEnv ?? customEnv;
  const envScopeSource = isolatedEnv ?? opts?.env;
  const envScopeKey =
    isolatedEnv !== undefined || opts?.env !== undefined
      ? `env:${
          readEnvValue(envScopeSource ?? {}, 'XDG_DATA_HOME', platform) ??
          readEnvValue(envScopeSource ?? {}, 'CLAUDE_CONFIG_DIR', platform) ??
          readEnvValue(envScopeSource ?? {}, 'CODEX_HOME', platform) ??
          readEnvValue(envScopeSource ?? {}, 'GEMINI_HOME', platform) ??
          readEnvValue(envScopeSource ?? {}, 'CODEBUDDY_CONFIG_DIR', platform) ??
          'custom'
        }`
      : undefined;

  let authState: OarRuntimeAuthState = 'unsupported';
  let accountLabel: string | undefined;
  let models: OarRuntimeModel[] | undefined;
  const authFn = rt.authStatus;
  const listModelsFn = rt.listModels;
  const canProbeAuth =
    typeof authFn === 'function' && snapshot !== undefined && snapshot.kind === 'available';
  const canProbeModels =
    opts?.includeModels === true &&
    snapshot !== undefined &&
    snapshot.kind === 'available' &&
    typeof listModelsFn === 'function';

  if (typeof authFn === 'function' && !canProbeAuth) {
    authState = 'unknown';
  }

  const [auth, rawResult] = await Promise.all([
    canProbeAuth && snapshot.kind === 'available'
      ? withTimeout(
          singleFlightRuntimeProbe(
            rt,
            'authStatus',
            () =>
              authFn.call(rt, snapshot, {
                timeoutMs,
                ...(effectiveEnv !== undefined ? { env: effectiveEnv } : {}),
              }),
            {
              forceRefresh: forceRefresh || (isolatedEnv === undefined && customEnv !== undefined),
              ...(envScopeKey !== undefined ? { scopeKey: envScopeKey } : {}),
            },
          ),
          timeoutMs,
          undefined,
        )
      : Promise.resolve(undefined),
    canProbeModels && snapshot.kind === 'available'
      ? withTimeout(
          singleFlightRuntimeProbe(
            rt,
            'listModels',
            () =>
              listModelsFn.call(rt, snapshot, {
                timeoutMs,
                ...(effectiveEnv !== undefined ? { env: effectiveEnv } : {}),
              }),
            {
              forceRefresh: forceRefresh || (isolatedEnv === undefined && customEnv !== undefined),
              ...(envScopeKey !== undefined ? { scopeKey: envScopeKey } : {}),
            },
          ),
          timeoutMs,
          undefined,
        )
      : Promise.resolve(undefined),
  ]);

  if (canProbeAuth) {
    if (auth === undefined) {
      authState = 'unknown';
    } else if (auth.kind === 'logged_in') {
      authState = 'logged_in';
      const acct = auth.account as
        | { displayName?: string; label?: string; email?: string }
        | undefined;
      const raw = acct?.email ?? acct?.displayName ?? acct?.label;
      if (raw !== undefined) {
        const cleaned = redactText(raw).trim();
        if (cleaned !== '') accountLabel = cleaned.slice(0, MAX_ACCOUNT_LEN);
      }
    } else if (auth.kind === 'logged_out') {
      authState = 'logged_out';
    } else {
      authState = 'unknown';
    }
  } else if (runtime === 'opencode' && snapshot !== undefined && snapshot.kind === 'available') {
    const ocEnv = effectiveEnv ?? toEnvRecord(env);
    const ocAuth = await withTimeout(
      probeOpencodeProviderAuth(snapshot, { env: ocEnv, timeoutMs }),
      timeoutMs,
      undefined,
    );
    if (ocAuth === undefined) {
      authState = 'unknown';
    } else if (ocAuth.kind === 'logged_in') {
      const expiresMs =
        ocAuth.account?.expiresAt !== undefined ? Date.parse(ocAuth.account.expiresAt) : Number.NaN;
      if (Number.isFinite(expiresMs) && expiresMs <= now()) {
        authState = 'logged_out';
      } else {
        authState = 'logged_in';
        const raw = ocAuth.account?.email ?? ocAuth.account?.displayName ?? ocAuth.account?.plan;
        if (raw !== undefined) {
          const cleaned = redactText(raw).trim();
          if (cleaned !== '') accountLabel = cleaned.slice(0, MAX_ACCOUNT_LEN);
        }
      }
    } else {
      authState = 'logged_out';
    }
  }

  if (canProbeModels) {
    const rawModels = Array.isArray(rawResult)
      ? rawResult
      : rawResult !== undefined && 'models' in rawResult && Array.isArray(rawResult.models)
        ? rawResult.models
        : undefined;
    if (rawModels !== undefined) {
      const mapped: OarRuntimeModel[] = [];
      for (const m of rawModels) {
        if (mapped.length >= MAX_MODELS) break;
        const id = m.id?.trim().slice(0, 256);
        if (!id) continue;
        const name = (m.displayName ?? m.id).trim().slice(0, 256) || id;
        const thinkingLevels = mapThinkingLevels(m.effortLevels);
        mapped.push({
          id,
          name,
          ...(thinkingLevels !== undefined ? { thinkingLevels } : {}),
        });
      }
      models = mapped;
    }
  }

  return {
    runtime,
    installState,
    ...(version !== undefined ? { version } : {}),
    installable,
    authState,
    ...(accountLabel !== undefined ? { accountLabel } : {}),
    ...(models !== undefined ? { models } : {}),
    ...(reason !== undefined ? { reason } : {}),
    probedAt: now(),
  };
}

export async function probeAllManagedRuntimes(
  opts?: ProbeManagedRuntimeOptions,
): Promise<OarRuntimeInventoryEntry[]> {
  return Promise.all(
    OAR_MANAGED_HARNESSES.map((descriptor) =>
      probeManagedRuntime(descriptor.id as OarManagedHarnessRuntime, opts),
    ),
  );
}

/**
 * Cairn-managed own-runtime-only installer/updater.
 * Calls OAR's `update()` (when already installed and supported) or `install()`,
 * then re-probes installation so callers always receive verified post-install state.
 */
export async function installManagedRuntime(
  runtime: OarManagedHarnessRuntime,
  opts?: InstallManagedRuntimeOptions,
): Promise<ManagedRuntimeInstallOutcome> {
  const env = opts?.env ?? process.env;
  const platform = opts?.platform ?? process.platform;
  ensureStandardCliPathsInEnv(env, { platform });
  ensureMacOsNoQuarantineEnv(env, platform);
  const rt = getManagedOarRuntime(runtime, opts);
  const timeoutMs = opts?.timeoutMs ?? defaultRuntimeProbeTimeoutMs(platform);
  const beforeSnapshot =
    typeof rt.installation === 'function'
      ? await withTimeout<InstallationSnapshot | undefined>(
          rt.installation({
            timeoutMs,
            ...(opts?.env !== undefined ? { env: toEnvRecord(env) } : {}),
          }),
          timeoutMs,
          undefined,
        )
      : undefined;
  const before = await probeManagedRuntime(runtime, {
    ...opts,
    includeModels: false,
  });

  const canUpgrade =
    beforeSnapshot !== undefined &&
    beforeSnapshot.kind === 'available' &&
    typeof rt.upgrade === 'function';
  const canInstall = typeof rt.install === 'function';
  if (!canUpgrade && !canInstall) {
    return {
      ok: before.installState === 'available',
      runtime,
      action: before.installState === 'available' ? 'already_available' : 'unsupported',
      before,
      after: before,
      ...(before.installState !== 'available'
        ? { error: `runtime '${runtime}' does not expose an OAR install() or upgrade() method` }
        : {}),
    };
  }

  const installOpts: InstallOptions | undefined =
    opts?.installOptions !== undefined
      ? opts.installOptions
      : opts?.line !== undefined
        ? ({ line: opts.line } as InstallOptions)
        : undefined;

  let plan: InstallPlan | undefined;
  if (typeof rt.installPlan === 'function') {
    try {
      plan = await rt.installPlan(installOpts);
    } catch {
      plan = undefined;
    }
  }

  const clearQuarantine = async (snapshot: InstallationSnapshot | undefined) => {
    if (platform !== 'darwin') return;
    const targets = collectMacOsQuarantineTargets(runtime, {
      ...(snapshot !== undefined ? { snapshot } : {}),
      env,
    });
    await stripMacOsQuarantine(targets, {
      platform,
      ...(opts?.runXattr !== undefined ? { runXattr: opts.runXattr } : {}),
    });
  };

  try {
    if (canUpgrade && beforeSnapshot !== undefined) {
      await clearQuarantine(beforeSnapshot);
    }
    const upgradeFn = rt.upgrade;
    const installFn = rt.install;
    const result =
      canUpgrade &&
      upgradeFn !== undefined &&
      beforeSnapshot !== undefined &&
      beforeSnapshot.kind === 'available'
        ? await upgradeFn(beforeSnapshot, {} as UpgradeOptions)
        : installFn !== undefined
          ? await installFn(installOpts)
          : undefined;
    const resultSnapshot =
      result !== undefined && 'installation' in result && result.installation !== undefined
        ? result.installation
        : beforeSnapshot;
    await clearQuarantine(resultSnapshot);
    const after = await probeManagedRuntime(runtime, {
      ...opts,
      includeModels: false,
      forceRefresh: true,
    });
    const ok = after.installState === 'available';
    return {
      ok,
      runtime,
      action: ok ? (before.installState === 'available' ? 'updated' : 'installed') : 'failed',
      before,
      after,
      ...(plan !== undefined ? { plan } : {}),
      ...(result !== undefined ? { result } : {}),
      ...(!ok
        ? {
            error:
              after.reason ??
              `OAR install() finished for '${runtime}' but installation probe still returned ${after.installState}`,
          }
        : {}),
    };
  } catch (err) {
    const after = await probeManagedRuntime(runtime, {
      ...opts,
      includeModels: false,
      forceRefresh: true,
    });
    return {
      ok: false,
      runtime,
      action: 'failed',
      before,
      after,
      ...(plan !== undefined ? { plan } : {}),
      error: scrubReason(err instanceof Error ? err.message : String(err)),
    };
  }
}
