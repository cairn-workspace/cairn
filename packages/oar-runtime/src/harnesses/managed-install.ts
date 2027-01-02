import { execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import type {
  InstallationSnapshot,
  InstallOptions,
  InstallPlan,
  InstallResult,
  ModelEntry,
  Runtime,
  UpgradeOptions,
  UpgradeResult,
} from '@botiverse/oar';
import {
  isFreeModel,
  isManagedCliRuntime,
  MANAGED_CLI_DESCRIPTORS,
  MANAGED_INSTALL_RUNTIME_IDS,
  type ManagedCliRuntime,
  type ManagedInstallRuntime,
  type ModelFreeMetadata,
  modelSupportsFastMode,
  normalizeModelDisplayName,
  OAR_HARNESS_CATALOG,
  type OarRuntimeAuthState,
  type OarRuntimeInstallState,
  type OarRuntimeInventoryEntry,
  type OarRuntimeModel,
  redactText,
  reportedThinking,
} from '@cairn/shared';
import { readEnvValue } from '@cairn/shared/shell-env';
import { probeEnvScopeKeyFromEnv } from './account-directory-env.js';
import { augmentPathEnv, managedRuntimeBinDirs, standardCliBinDirs } from './acp/platform.js';
import { doubaoRuntime } from './doubao-runtime.js';
import { resolveOarHarnessRuntime } from './harness-registry.js';
import { mapServiceTierDetails, mapThinkingDetails } from './model-option-details.js';
import { probeOpencodeProviderAuth } from './provider-auth.js';
import { singleFlightRuntimeProbe } from './runtime-probe-singleflight.js';

const execFileAsync = promisify(execFile);
const DEFAULT_PROBE_TIMEOUT_MS = 25_000;
const DEFAULT_WIN32_PROBE_TIMEOUT_MS = 25_000;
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

function cliCommandOf(runtime: ManagedInstallRuntime): string | undefined {
  if (isManagedCliRuntime(runtime)) {
    return MANAGED_CLI_DESCRIPTORS.find((descriptor) => descriptor.id === runtime)?.cliCommand;
  }
  return OAR_HARNESS_CATALOG[runtime]?.cliCommand ?? undefined;
}

export function collectMacOsQuarantineTargets(
  runtime: ManagedInstallRuntime,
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
      ...standardCliBinDirs('darwin', env, home),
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
  addCommand(cliCommandOf(runtime));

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
    } catch (err) {
      const code =
        typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string'
          ? err.code
          : undefined;
      if (code !== 'ENOENT') {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[oar-runtime/managed-install] resolve realpath (${target}) failed: ${msg}`);
      }
    }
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
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(
        `[oar-runtime/managed-install] strip macOS quarantine (${target}) failed: ${msg}`,
      );
    }
  }
  return cleared;
}

export interface EnsureStandardCliPathsOptions {
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly cairnHome?: string;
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
  const extraDirs = opts?.cairnHome ? managedRuntimeBinDirs(opts.cairnHome) : undefined;
  const { pathValue } = augmentPathEnv(env, platform, homeDir, {
    includeLegacyUnixDirs: true,
    ...(extraDirs !== undefined && extraDirs.length > 0 ? { extraDirs } : {}),
  });
  if (platform === 'win32') {
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === 'PATH' && key !== 'PATH') delete env[key];
    }
    env.PATH = pathValue;
  }
  return pathValue;
}
const MAX_VERSION_LEN = 64;
const MAX_REASON_LEN = 400;
const MAX_ACCOUNT_LEN = 200;
const MAX_MODELS = 200;

export const CORE_STARTUP_CATALOG_RUNTIMES: readonly ManagedInstallRuntime[] = Object.freeze([
  'claude',
  'codex',
  'antigravity',
  'opencode',
  'pi',
]);

const CORE_STARTUP_CATALOG_SET: ReadonlySet<string> = new Set(CORE_STARTUP_CATALOG_RUNTIMES);

export function isCoreStartupCatalogRuntime(runtime: ManagedInstallRuntime): boolean {
  return CORE_STARTUP_CATALOG_SET.has(runtime);
}

export type ManagedRuntimeCatalogPolicy = 'all' | 'core_when_logged_in';

export interface ManagedRuntimeRegistryOverrides {
  readonly piRuntime?: ManagedRuntimeLike;
  readonly runtimes?: Readonly<Partial<Record<ManagedInstallRuntime, ManagedRuntimeLike>>>;
}

export interface ProbeManagedRuntimeOptions extends ManagedRuntimeRegistryOverrides {
  readonly timeoutMs?: number;
  readonly now?: () => number;
  readonly includeModels?: boolean;
  readonly catalogPolicy?: ManagedRuntimeCatalogPolicy;
  readonly forceRefresh?: boolean;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly cairnHome?: string;
  readonly envForRuntime?: (runtime: ManagedInstallRuntime) => Record<string, string> | undefined;
  readonly onInstallation?: (
    runtime: ManagedInstallRuntime,
    snapshot: InstallationSnapshot | undefined,
  ) => void;
}

export interface InstallManagedRuntimeOptions extends ManagedRuntimeRegistryOverrides {
  readonly line?: string;
  readonly installOptions?: InstallOptions;
  readonly timeoutMs?: number;
  readonly now?: () => number;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly cairnHome?: string;
  readonly runXattr?: (target: string) => Promise<void> | void;
}

export interface ManagedRuntimeInstallOutcome {
  readonly ok: boolean;
  readonly runtime: ManagedInstallRuntime;
  readonly action: 'installed' | 'updated' | 'already_available' | 'unsupported' | 'failed';
  readonly before: OarRuntimeInventoryEntry;
  readonly after: OarRuntimeInventoryEntry;
  readonly plan?: InstallPlan;
  readonly result?: InstallResult | UpgradeResult;
  readonly error?: string;
}

export type ManagedRuntimeLike = Pick<Runtime, 'id' | 'installation'> &
  Partial<
    Pick<
      Runtime,
      | 'install'
      | 'installPlan'
      | 'installLines'
      | 'upgrade'
      | 'authStatus'
      | 'listModels'
      | 'session'
    >
  >;

function scrubReason(text: string): string {
  return redactText(text).trim().slice(0, MAX_REASON_LEN);
}

function defaultInstallLine(rt: ManagedRuntimeLike): string | undefined {
  const lines = rt.installLines;
  if (!Array.isArray(lines) || lines.length === 0) return undefined;
  return lines[lines.length - 1]?.line;
}

function tailDiagnosticLine(output: string | undefined): string | undefined {
  if (output === undefined) return undefined;
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return lines.length > 0 ? lines[lines.length - 1] : undefined;
}

function formatInstallResultError(
  runtime: ManagedInstallRuntime,
  result: InstallResult | UpgradeResult | undefined,
  after: OarRuntimeInventoryEntry,
): string {
  if (result !== undefined && result.kind === 'unsupported') {
    const detail =
      'detail' in result && typeof result.detail === 'string' && result.detail.trim() !== ''
        ? `${result.reason}: ${result.detail}`
        : `unsupported (${result.reason})`;
    return scrubReason(detail);
  }
  if (result !== undefined && result.kind === 'failed') {
    const parts: string[] = [];
    if ('reason' in result && typeof result.reason === 'string' && result.reason.trim() !== '') {
      parts.push(result.reason);
    }
    if (
      'probeCode' in result &&
      typeof result.probeCode === 'string' &&
      result.probeCode.trim() !== ''
    ) {
      parts.push(result.probeCode);
    }
    if ('exitCode' in result && typeof result.exitCode === 'number') {
      parts.push(`exit ${result.exitCode}`);
    }
    const tail =
      'output' in result && typeof result.output === 'string'
        ? tailDiagnosticLine(result.output)
        : undefined;
    const header =
      parts.length > 0
        ? `${runtime} install failed (${parts.join(', ')})`
        : `${runtime} install failed`;
    return scrubReason(tail !== undefined ? `${header}: ${tail}` : header);
  }
  return (
    after.reason ??
    `OAR install() finished for '${runtime}' but installation probe still returned ${after.installState}`
  );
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

const MANAGED_CLI_RUNTIME_IMPLS: Readonly<Record<ManagedCliRuntime, ManagedRuntimeLike>> = {
  doubao: doubaoRuntime,
};

export function getManagedOarRuntime(
  runtime: ManagedInstallRuntime,
  opts?: ManagedRuntimeRegistryOverrides,
): ManagedRuntimeLike {
  const override = opts?.runtimes?.[runtime] ?? (runtime === 'pi' ? opts?.piRuntime : undefined);
  if (override !== undefined) return override;
  return isManagedCliRuntime(runtime)
    ? MANAGED_CLI_RUNTIME_IMPLS[runtime]
    : resolveOarHarnessRuntime(runtime);
}

function snapshotInstallState(snapshot: InstallationSnapshot | undefined): {
  installState: OarRuntimeInstallState;
  version?: string;
  reason?: string;
} {
  if (snapshot === undefined)
    return { installState: 'failed', reason: 'installation probe timed out' };
  if (snapshot.kind === 'available') {
    const version = 'version' in snapshot ? boundedVersion(snapshot.version) : undefined;
    return { installState: 'available', ...(version !== undefined ? { version } : {}) };
  }
  if (snapshot.kind === 'not_found') return { installState: 'not_found' };
  const reason =
    'reason' in snapshot && typeof snapshot.reason === 'string'
      ? scrubReason(snapshot.reason)
      : undefined;
  return { installState: 'unsupported', ...(reason !== undefined ? { reason } : {}) };
}

/**
 * Map raw `listModels` entries into the shared model record shape used by both
 * `runtimes[].models` and per-account `accounts[vendor].accounts[].models`.
 */
export function mapRuntimeModels(
  runtime: string,
  rawModels: readonly ModelEntry[],
): OarRuntimeModel[] {
  const mapped: OarRuntimeModel[] = [];
  for (const m of rawModels) {
    if (mapped.length >= MAX_MODELS) break;
    const id = m.id?.trim().slice(0, 256);
    if (!id) continue;
    const freeMeta = m as ModelFreeMetadata;
    const free = isFreeModel(id, m.displayName, freeMeta);
    const name = normalizeModelDisplayName(id, m.displayName, freeMeta).slice(0, 256) || id;
    const descProp = (m as { description?: unknown }).description;
    const rawDescription = typeof descProp === 'string' ? descProp.trim().slice(0, 512) : '';
    const thinkingDetails = mapThinkingDetails(m.effortDetails);
    const serviceTierDetails = mapServiceTierDetails(m.serviceTierDetails, m.serviceTiers);
    const supportsFastMode = modelSupportsFastMode(id, {
      runtime,
      serviceTiers: m.serviceTiers,
    });
    mapped.push({
      id,
      name,
      ...(m.default === true ? { default: true as const } : {}),
      ...(rawDescription !== '' ? { description: rawDescription } : {}),
      ...reportedThinking(m),
      ...(thinkingDetails !== undefined ? { thinkingDetails } : {}),
      ...(supportsFastMode ? { supportsFastMode: true as const } : {}),
      ...(free ? { free: true as const } : {}),
      ...(serviceTierDetails !== undefined ? { serviceTierDetails } : {}),
    });
  }
  return mapped;
}

export async function probeManagedRuntime(
  runtime: ManagedInstallRuntime,
  opts?: ProbeManagedRuntimeOptions,
): Promise<OarRuntimeInventoryEntry> {
  const env = opts?.env ?? process.env;
  const platform = opts?.platform ?? process.platform;
  ensureStandardCliPathsInEnv(env, {
    platform,
    ...(opts?.cairnHome !== undefined ? { cairnHome: opts.cairnHome } : {}),
  });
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
              maxInFlightMs: timeoutMs,
              ...(installScopeKey !== undefined ? { scopeKey: installScopeKey } : {}),
            },
          ),
          timeoutMs,
          undefined,
        )
      : undefined;
  opts?.onInstallation?.(runtime, snapshot);
  const { installState, version, reason } = snapshotInstallState(snapshot);

  const isolatedEnv = opts?.envForRuntime?.(runtime);
  const effectiveEnv = isolatedEnv ?? customEnv;
  const envScopeSource = isolatedEnv ?? opts?.env;
  const envScopeKey =
    isolatedEnv !== undefined || opts?.env !== undefined
      ? probeEnvScopeKeyFromEnv(envScopeSource ?? {}, runtime, platform)
      : undefined;

  let authState: OarRuntimeAuthState = 'unsupported';
  let accountLabel: string | undefined;
  let models: OarRuntimeModel[] | undefined;
  const authFn = rt.authStatus;
  const listModelsFn = rt.listModels;
  const catalogPolicy = opts?.catalogPolicy ?? 'all';
  const canProbeAuth =
    typeof authFn === 'function' && snapshot !== undefined && snapshot.kind === 'available';
  const canProbeModels =
    opts?.includeModels === true &&
    snapshot !== undefined &&
    snapshot.kind === 'available' &&
    typeof listModelsFn === 'function' &&
    (catalogPolicy === 'all' || isCoreStartupCatalogRuntime(runtime));

  if (typeof authFn === 'function' && !canProbeAuth) {
    authState = 'unknown';
  }

  const runAuthProbe = () =>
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
              maxInFlightMs: timeoutMs,
              ...(envScopeKey !== undefined ? { scopeKey: envScopeKey } : {}),
            },
          ),
          timeoutMs,
          undefined,
        )
      : Promise.resolve(undefined);

  const runModelsProbe = () =>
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
              maxInFlightMs: timeoutMs,
              ...(envScopeKey !== undefined ? { scopeKey: envScopeKey } : {}),
            },
          ),
          timeoutMs,
          undefined,
        )
      : Promise.resolve(undefined);

  const [auth, concurrentRawResult] =
    catalogPolicy === 'all'
      ? await Promise.all([runAuthProbe(), runModelsProbe()])
      : [await runAuthProbe(), undefined];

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
      authState = ocAuth.kind === 'logged_out' ? 'logged_out' : 'unknown';
    }
  }

  const shouldProbeDeferredModels =
    catalogPolicy !== 'all' &&
    canProbeModels &&
    (authState === 'logged_in' || (!canProbeAuth && runtime !== 'opencode'));
  const rawResult =
    catalogPolicy === 'all'
      ? concurrentRawResult
      : shouldProbeDeferredModels
        ? await runModelsProbe()
        : undefined;

  if (canProbeModels && (catalogPolicy === 'all' || shouldProbeDeferredModels)) {
    const rawModels = Array.isArray(rawResult)
      ? rawResult
      : rawResult !== undefined && 'models' in rawResult && Array.isArray(rawResult.models)
        ? rawResult.models
        : undefined;
    if (rawModels !== undefined) {
      models = mapRuntimeModels(runtime, rawModels);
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
    MANAGED_INSTALL_RUNTIME_IDS.map((runtime) => probeManagedRuntime(runtime, opts)),
  );
}

/**
 * Cairn-managed own-runtime-only installer/updater.
 * Calls OAR's `update()` (when already installed and supported) or `install()`,
 * then re-probes installation so callers always receive verified post-install state.
 */
const installsInFlight = new Map<ManagedInstallRuntime, Promise<ManagedRuntimeInstallOutcome>>();

export function installManagedRuntime(
  runtime: ManagedInstallRuntime,
  opts?: InstallManagedRuntimeOptions,
): Promise<ManagedRuntimeInstallOutcome> {
  const running = installsInFlight.get(runtime);
  if (running !== undefined) return running;
  const install = installManagedRuntimeNow(runtime, opts).finally(() => {
    installsInFlight.delete(runtime);
  });
  installsInFlight.set(runtime, install);
  return install;
}

async function installManagedRuntimeNow(
  runtime: ManagedInstallRuntime,
  opts?: InstallManagedRuntimeOptions,
): Promise<ManagedRuntimeInstallOutcome> {
  const env = opts?.env ?? process.env;
  const platform = opts?.platform ?? process.platform;
  ensureStandardCliPathsInEnv(env, {
    platform,
    ...(opts?.cairnHome !== undefined ? { cairnHome: opts.cairnHome } : {}),
  });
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

  const resolvedLine = opts?.installOptions?.line ?? opts?.line ?? defaultInstallLine(rt);
  const installOpts: InstallOptions | undefined =
    opts?.installOptions !== undefined || resolvedLine !== undefined
      ? {
          ...(opts?.installOptions ?? {}),
          ...(resolvedLine !== undefined ? { line: resolvedLine } : {}),
        }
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
      action: ok
        ? before.installState === 'available'
          ? 'updated'
          : 'installed'
        : result?.kind === 'unsupported'
          ? 'unsupported'
          : 'failed',
      before,
      after,
      ...(plan !== undefined ? { plan } : {}),
      ...(result !== undefined ? { result } : {}),
      ...(!ok ? { error: formatInstallResultError(runtime, result, after) } : {}),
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
