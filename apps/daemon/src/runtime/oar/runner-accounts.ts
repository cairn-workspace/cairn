import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  type AvailableInstallation,
  codexRuntime,
  type LoginResult,
  type ProviderLoginInteraction,
  type Runtime,
} from '@botiverse/oar';
import {
  claudeRuntime,
  copyRuntimeNativeCredentials,
  ensureStandardCliPathsInEnv,
  type OpencodeAuthProbeResult,
  probeAntigravityLocalEmail,
  probeAntigravityLocalPlan,
  probeOpencodeProviderAuth,
  resolveOarHarnessRuntime,
  runtimePrimaryStoreFile,
  runtimeSecretEnvKeys,
  singleFlightRuntimeProbe,
} from '@cairn/oar-runtime';
import {
  ACCOUNT_VENDOR_NAMES,
  type AccountState,
  accountVendorScope,
  type MachineAccountEntry,
  type MachineAccountLoginEventBody,
  type MachineAccountsCapabilities,
  type MachineAccountUsage,
  type MachineAccountUsageWindow,
  type MachineVendorAccounts,
  OAR_RUNNER_ACCOUNT_VENDORS,
  type OarManagedHarnessRuntime,
  type OarRunnerAccountVendor,
} from '@cairn/shared';
import type { SessionlessRuntime } from './sessionless.js';

export type RunnerAccountRuntime = SessionlessRuntime & Partial<Pick<Runtime, 'login'>>;

export const RUNNER_ACCOUNT_VENDORS: readonly OarRunnerAccountVendor[] = OAR_RUNNER_ACCOUNT_VENDORS;
export type RunnerAccountVendor = OarRunnerAccountVendor;

/** Env vars stripped when launching Claude workers so the active account dir is authoritative. */
export const CLAUDE_STRIPPED_ENV_KEYS: readonly string[] = runtimeSecretEnvKeys(claudeRuntime);
export const CODEBUDDY_STRIPPED_ENV_KEYS: readonly string[] = runtimeSecretEnvKeys(
  resolveOarHarnessRuntime('codebuddy'),
);

export interface StoredAccountMeta {
  readonly id: string;
  readonly label: string;
  readonly paused: boolean;
  readonly limitedUntil?: number;
  readonly cooldownUntil?: number;
  readonly lastIdentity?: string;
  readonly lastPlan?: string;
}

export interface StoredVendorState {
  readonly activeAccountId: string | null;
  readonly order: readonly string[];
  readonly accounts: Record<string, StoredAccountMeta>;
  readonly importedSystemLogin?: boolean;
  readonly systemLoginDismissed?: boolean;
}

interface PersistedAccountsFile {
  readonly version: 1;
  readonly vendors: Partial<Record<RunnerAccountVendor, StoredVendorState>>;
}

export interface RunnerAccountsManagerOptions {
  readonly home: string;
  readonly runtimes?: Partial<Record<RunnerAccountVendor, RunnerAccountRuntime>>;
  readonly probeOpencodeAuth?: (
    installation: AvailableInstallation,
    env: Record<string, string>,
  ) => Promise<OpencodeAuthProbeResult>;
  readonly disableHostProbes?: boolean;
  readonly probeTimeoutMs?: number;
  readonly now?: () => number;
  readonly onChange?: () => void;
}

const DEFAULT_PROBE_TIMEOUT_MS = 10_000;

interface ProbedUsageRecord {
  readonly fingerprint: string;
  readonly usage: MachineAccountUsage;
}

function usageWindowSortKey(window: MachineAccountUsageWindow): string {
  const scopeName =
    window.scope !== undefined && window.scope.kind !== 'account' ? window.scope.name : '';
  return JSON.stringify([
    window.id ?? '',
    window.name,
    window.scope?.kind ?? '',
    scopeName,
    window.durationMs ?? -1,
    window.resetsAt ?? '',
    window.usedPercent,
  ]);
}

function compareUsageWindows(a: MachineAccountUsageWindow, b: MachineAccountUsageWindow): number {
  const keyA = usageWindowSortKey(a);
  const keyB = usageWindowSortKey(b);
  return keyA < keyB ? -1 : keyA > keyB ? 1 : 0;
}

function canonicalUsageFingerprint(input: {
  readonly windows: readonly MachineAccountUsageWindow[];
  readonly state: AccountState;
  readonly plan: string | undefined;
  readonly identity: string | undefined;
}): string {
  const sortedWindows = [...input.windows].sort(compareUsageWindows);
  return JSON.stringify({
    state: input.state,
    plan: input.plan ?? null,
    identity: input.identity ?? null,
    windows: sortedWindows,
  });
}

function cloneUsage(usage: MachineAccountUsage): MachineAccountUsage {
  return {
    windows: usage.windows.map((window) => ({
      ...window,
      ...(window.scope !== undefined ? { scope: { ...window.scope } } : {}),
    })),
    updatedAt: usage.updatedAt,
  };
}

function ensureDir0700(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Best-effort on filesystems without POSIX modes.
  }
}

function writeJsonAtomic0600(filePath: string, value: unknown): void {
  ensureDir0700(join(filePath, '..'));
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  try {
    chmodSync(tmpPath, 0o600);
  } catch {
    // Best-effort.
  }
  renameSync(tmpPath, filePath);
}

const LEGACY_SYSTEM_ACCOUNT_ID = 'system';

function defaultVendorState(): StoredVendorState {
  return {
    activeAccountId: null,
    order: [],
    accounts: {},
    importedSystemLogin: false,
    systemLoginDismissed: false,
  };
}

function normalizeVendorState(raw: StoredVendorState | undefined): {
  state: StoredVendorState;
  migrated: boolean;
} {
  const base = raw ?? defaultVendorState();
  const accounts: Record<string, StoredAccountMeta> = {};
  let migrated = false;
  for (const [id, meta] of Object.entries(base.accounts ?? {})) {
    if (!id.trim()) continue;
    if (id === LEGACY_SYSTEM_ACCOUNT_ID) {
      migrated = true;
      continue;
    }
    accounts[id] = {
      id,
      label: typeof meta.label === 'string' && meta.label.trim() !== '' ? meta.label.trim() : id,
      paused: meta.paused === true,
      ...(typeof meta.limitedUntil === 'number' ? { limitedUntil: meta.limitedUntil } : {}),
      ...(typeof meta.cooldownUntil === 'number' ? { cooldownUntil: meta.cooldownUntil } : {}),
      ...(typeof meta.lastIdentity === 'string' && meta.lastIdentity.trim() !== ''
        ? { lastIdentity: meta.lastIdentity.trim().slice(0, 200) }
        : {}),
      ...(typeof meta.lastPlan === 'string' && meta.lastPlan.trim() !== ''
        ? { lastPlan: meta.lastPlan.trim().slice(0, 64) }
        : {}),
    };
  }
  const orderSet = new Set<string>();
  const order: string[] = [];
  for (const id of base.order ?? []) {
    if (id !== LEGACY_SYSTEM_ACCOUNT_ID && accounts[id] !== undefined && !orderSet.has(id)) {
      orderSet.add(id);
      order.push(id);
    }
  }
  for (const id of Object.keys(accounts)) {
    if (!orderSet.has(id)) {
      orderSet.add(id);
      order.push(id);
    }
  }
  const rawActive =
    typeof base.activeAccountId === 'string' && base.activeAccountId !== LEGACY_SYSTEM_ACCOUNT_ID
      ? base.activeAccountId
      : null;
  const activeAccountId =
    rawActive !== null && accounts[rawActive] !== undefined ? rawActive : (order[0] ?? null);
  const importedSystemLogin = base.importedSystemLogin === true;
  const systemLoginDismissed = base.systemLoginDismissed === true;
  return {
    state: { activeAccountId, order, accounts, importedSystemLogin, systemLoginDismissed },
    migrated,
  };
}

function copyIfExists(src: string, dst: string): void {
  if (!existsSync(src)) return;
  try {
    ensureDir0700(join(dst, '..'));
    const stat = lstatSync(src);
    if (stat.isDirectory()) {
      cpSync(src, dst, { recursive: true, force: true });
    } else {
      copyFileSync(src, dst);
      try {
        chmodSync(dst, 0o600);
      } catch {
        // Best-effort POSIX mode.
      }
    }
  } catch {
    // Best-effort native credential copy.
  }
}

function copyNativeCliCredentials(
  home: string,
  vendor: RunnerAccountVendor,
  accountId: string,
  env: Readonly<Record<string, string | undefined>>,
): void {
  const dir = accountDirFor(home, vendor, accountId);
  ensureDir0700(dir);
  const userHome = homedir();
  const xdgConfig =
    typeof env.XDG_CONFIG_HOME === 'string' && env.XDG_CONFIG_HOME.trim() !== ''
      ? env.XDG_CONFIG_HOME.trim()
      : join(userHome, '.config');
  switch (vendor) {
    case 'claude': {
      copyRuntimeNativeCredentials(claudeRuntime, env, { CLAUDE_CONFIG_DIR: dir }, userHome);
      break;
    }
    case 'codex': {
      copyRuntimeNativeCredentials(codexRuntime, env, { CODEX_HOME: dir }, userHome);
      break;
    }
    case 'devin': {
      const targetEnv = accountEnvFor(home, vendor, accountId);
      copyRuntimeNativeCredentials(resolveOarHarnessRuntime('devin'), env, targetEnv, userHome);
      break;
    }
    case 'opencode': {
      const opencodeRt = resolveOarHarnessRuntime('opencode');
      const targetEnv = accountEnvFor(home, vendor, accountId);
      copyRuntimeNativeCredentials(opencodeRt, env, targetEnv, userHome);
      const srcAuth = runtimePrimaryStoreFile(opencodeRt, env, userHome);
      const dstAuth = runtimePrimaryStoreFile(opencodeRt, targetEnv, userHome);
      if (srcAuth && dstAuth) {
        copyIfExists(join(dirname(srcAuth), 'opencode.db'), join(dirname(dstAuth), 'opencode.db'));
      }
      break;
    }
    case 'antigravity': {
      const srcDir =
        typeof env.CAIRN_ANTIGRAVITY_ACCOUNT_DIR === 'string' &&
        env.CAIRN_ANTIGRAVITY_ACCOUNT_DIR.trim() !== ''
          ? env.CAIRN_ANTIGRAVITY_ACCOUNT_DIR.trim()
          : join(xdgConfig, 'antigravity');
      copyIfExists(srcDir, dir);
      break;
    }
    case 'codebuddy': {
      copyRuntimeNativeCredentials(
        resolveOarHarnessRuntime('codebuddy'),
        env,
        { CODEBUDDY_CONFIG_DIR: dir },
        userHome,
      );
      break;
    }
  }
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

function linkSharedHistorySubdir(sharedRoot: string, accountDir: string, subdir: string): void {
  ensureDir0700(sharedRoot);
  const linkPath = join(accountDir, subdir);
  try {
    if (lstatSync(linkPath)) return;
  } catch {
    // linkPath does not exist yet; link it to the shared history folder.
  }
  try {
    symlinkSync(sharedRoot, linkPath, 'dir');
  } catch {
    // Best-effort on filesystems without directory symlinks.
  }
}

function extractDevinStaticToken(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  for (const line of trimmed.split(/\r?\n/)) {
    const match = /^\s*(?:devin_)?api_token\s*=\s*(?:"([^"]+)"|'([^']+)')\s*$/.exec(line);
    const val = (match?.[1] ?? match?.[2])?.trim();
    if (val) return val;
  }
  return trimmed.includes('\n') ? null : trimmed;
}

function devinCredentialsPathForEnv(env: Readonly<Record<string, string | undefined>>): string {
  const resolved = runtimePrimaryStoreFile(resolveOarHarnessRuntime('devin'), env);
  if (resolved === null) {
    throw new Error('devinRuntime credentials store did not resolve a file path');
  }
  return resolved;
}

function probeDevinLocalAuth(probeEnv: Readonly<Record<string, string>>): {
  kind: 'logged_in' | 'logged_out';
} {
  const credPath = devinCredentialsPathForEnv(probeEnv);
  if (!existsSync(credPath)) return { kind: 'logged_out' };
  try {
    const token = extractDevinStaticToken(readFileSync(credPath, 'utf8'));
    return token ? { kind: 'logged_in' } : { kind: 'logged_out' };
  } catch {
    return { kind: 'logged_out' };
  }
}

export { probeAntigravityLocalEmail, probeAntigravityLocalPlan };

export function isRunnerAccountVendor(vendor: string): vendor is RunnerAccountVendor {
  return (RUNNER_ACCOUNT_VENDORS as readonly string[]).includes(vendor);
}

export function accountDirFor(
  home: string,
  vendor: RunnerAccountVendor,
  accountId: string,
): string {
  return join(home, 'accounts', vendor, accountId);
}

/**
 * Env overrides for launching or probing a specific managed vendor account on this runner.
 */
export function accountEnvFor(
  home: string,
  vendor: RunnerAccountVendor,
  accountId: string,
): Record<string, string> {
  const dir = accountDirFor(home, vendor, accountId);
  ensureDir0700(dir);
  switch (vendor) {
    case 'claude':
      linkSharedHistorySubdir(
        join(home, 'accounts', 'claude', '_shared', 'projects'),
        dir,
        'projects',
      );
      return { CLAUDE_CONFIG_DIR: dir };
    case 'codex':
      linkSharedHistorySubdir(
        join(home, 'accounts', 'codex', '_shared', 'sessions'),
        dir,
        'sessions',
      );
      return { CODEX_HOME: dir };
    case 'antigravity':
      return { CAIRN_ANTIGRAVITY_ACCOUNT_DIR: dir };
    case 'codebuddy':
      return { CODEBUDDY_CONFIG_DIR: dir };
    default: {
      const dataDir = join(dir, 'data');
      const stateDir = join(dir, 'state');
      const configDir = join(dir, 'config');
      ensureDir0700(dataDir);
      ensureDir0700(stateDir);
      ensureDir0700(configDir);
      return {
        XDG_DATA_HOME: dataDir,
        XDG_STATE_HOME: stateDir,
        XDG_CONFIG_HOME: configDir,
      };
    }
  }
}

function stripEnvKeys(
  env: Readonly<Record<string, string | undefined>>,
  keys: readonly string[],
): Record<string, string> {
  const out: Record<string, string> = {};
  const stripped = new Set<string>(keys);
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || stripped.has(key)) continue;
    out[key] = value;
  }
  return out;
}

export function stripClaudeAuthEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  return stripEnvKeys(env, CLAUDE_STRIPPED_ENV_KEYS);
}

function baseVendorProbeEnv(
  vendor: RunnerAccountVendor,
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  if (vendor === 'claude') return stripEnvKeys(env, CLAUDE_STRIPPED_ENV_KEYS);
  if (vendor === 'codebuddy') return stripEnvKeys(env, CODEBUDDY_STRIPPED_ENV_KEYS);
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

export interface StartRunnerLoginOptions {
  readonly loginId: string;
  readonly vendor: RunnerAccountVendor;
  readonly label?: string;
  readonly accountId?: string;
  readonly onEvent: (event: MachineAccountLoginEventBody) => void | Promise<void>;
}

interface ActiveLoginEntry {
  readonly controller: AbortController;
  submitCode?: (code: string) => void;
  rejectCode?: (err: Error) => void;
}

export class RunnerAccountsManager {
  private readonly home: string;
  private readonly statePath: string;
  private readonly runtimes: Record<RunnerAccountVendor, RunnerAccountRuntime>;
  private readonly probeOpencodeAuth: (
    installation: AvailableInstallation,
    env: Record<string, string>,
  ) => Promise<OpencodeAuthProbeResult>;
  private readonly disableHostProbes: boolean;
  private readonly probeTimeoutMs: number;
  private readonly now: () => number;
  private readonly onChange?: () => void;
  private readonly activeLogins = new Map<string, ActiveLoginEntry>();
  private readonly lastProbedStates = new Map<string, AccountState>();
  private readonly lastProbedUsage = new Map<string, ProbedUsageRecord>();
  private readonly accountGenerations = new Map<string, number>();
  private readonly antigravityPlanCache = new Map<string, { plan: string; expiresAt: number }>();
  private vendors: Record<RunnerAccountVendor, StoredVendorState>;

  constructor(options: RunnerAccountsManagerOptions) {
    this.home = options.home;
    this.statePath = join(options.home, 'accounts', 'state.json');
    this.disableHostProbes = options.disableHostProbes === true;
    this.probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    this.now = options.now ?? (() => Date.now());
    this.onChange = options.onChange;
    this.probeOpencodeAuth =
      options.probeOpencodeAuth ??
      ((installation, env) =>
        probeOpencodeProviderAuth(installation, { env, timeoutMs: this.probeTimeoutMs }));
    this.runtimes = Object.fromEntries(
      RUNNER_ACCOUNT_VENDORS.map((vendor) => [
        vendor,
        options.runtimes?.[vendor] ??
          (resolveOarHarnessRuntime(
            vendor as OarManagedHarnessRuntime,
          ) as unknown as RunnerAccountRuntime),
      ]),
    ) as Record<RunnerAccountVendor, RunnerAccountRuntime>;
    const loaded = this.loadState();
    this.vendors = loaded.vendors;
    if (loaded.migrated) {
      this.saveState();
    }
  }

  private loadState(): {
    vendors: Record<RunnerAccountVendor, StoredVendorState>;
    migrated: boolean;
  } {
    let parsed: PersistedAccountsFile | undefined;
    if (existsSync(this.statePath)) {
      try {
        const raw = JSON.parse(readFileSync(this.statePath, 'utf8')) as PersistedAccountsFile;
        if (raw && typeof raw === 'object' && raw.vendors && typeof raw.vendors === 'object') {
          parsed = raw;
        }
      } catch {
        // Corrupt state file falls back to clean empty managed accounts.
      }
    }
    let migrated = false;
    const vendors = {} as Record<RunnerAccountVendor, StoredVendorState>;
    for (const vendor of RUNNER_ACCOUNT_VENDORS) {
      const normalized = normalizeVendorState(parsed?.vendors?.[vendor]);
      vendors[vendor] = normalized.state;
      if (normalized.migrated) migrated = true;
    }
    return { vendors, migrated };
  }

  private saveState(): void {
    const file: PersistedAccountsFile = {
      version: 1,
      vendors: this.vendors,
    };
    writeJsonAtomic0600(this.statePath, file);
  }

  activeAccountId(vendor: RunnerAccountVendor): string | null {
    return this.vendors[vendor].activeAccountId;
  }

  listVendorAccounts(vendor: RunnerAccountVendor): StoredAccountMeta[] {
    const cur = this.vendors[vendor];
    return cur.order
      .map((id) => cur.accounts[id])
      .filter((m): m is StoredAccountMeta => m !== undefined);
  }

  ensureAccount(vendor: RunnerAccountVendor, accountId: string, label?: string): StoredAccountMeta {
    const cur = this.vendors[vendor];
    const existing = cur.accounts[accountId];
    if (existing !== undefined) {
      if (label !== undefined && label.trim() !== '' && existing.label !== label.trim()) {
        return this.patchAccount(vendor, accountId, { label: label.trim() });
      }
      return existing;
    }
    ensureDir0700(accountDirFor(this.home, vendor, accountId));
    const meta: StoredAccountMeta = {
      id: accountId,
      label: label?.trim() || accountId,
      paused: false,
    };
    this.vendors[vendor] = {
      ...cur,
      activeAccountId: cur.activeAccountId ?? accountId,
      order: [...cur.order, accountId],
      accounts: { ...cur.accounts, [accountId]: meta },
    };
    this.saveState();
    this.onChange?.();
    return meta;
  }

  setActive(vendor: RunnerAccountVendor, accountId: string): boolean {
    const cur = this.vendors[vendor];
    if (cur.accounts[accountId] === undefined) {
      // Allow activating an existing directory on disk (e.g. pre-populated account dir).
      if (existsSync(accountDirFor(this.home, vendor, accountId))) {
        this.ensureAccount(vendor, accountId);
      } else {
        return false;
      }
    }
    const updated = this.vendors[vendor];
    if (updated.activeAccountId === accountId) return true;
    this.vendors[vendor] = { ...updated, activeAccountId: accountId };
    this.saveState();
    this.onChange?.();
    return true;
  }

  patchAccount(
    vendor: RunnerAccountVendor,
    accountId: string,
    patch: {
      label?: string;
      paused?: boolean;
      limitedUntil?: number | null;
      cooldownUntil?: number | null;
    },
  ): StoredAccountMeta {
    const cur = this.vendors[vendor];
    const existing = cur.accounts[accountId];
    if (existing === undefined) {
      throw new Error(`Account ${accountId} not found for vendor ${vendor}`);
    }
    const next: StoredAccountMeta = {
      id: existing.id,
      label:
        patch.label !== undefined && patch.label.trim() !== ''
          ? patch.label.trim()
          : existing.label,
      paused: patch.paused !== undefined ? patch.paused : existing.paused,
      ...(patch.limitedUntil === null
        ? {}
        : patch.limitedUntil !== undefined
          ? { limitedUntil: patch.limitedUntil }
          : existing.limitedUntil !== undefined
            ? { limitedUntil: existing.limitedUntil }
            : {}),
      ...(patch.cooldownUntil === null
        ? {}
        : patch.cooldownUntil !== undefined
          ? { cooldownUntil: patch.cooldownUntil }
          : existing.cooldownUntil !== undefined
            ? { cooldownUntil: existing.cooldownUntil }
            : {}),
      ...(existing.lastIdentity !== undefined ? { lastIdentity: existing.lastIdentity } : {}),
      ...(existing.lastPlan !== undefined ? { lastPlan: existing.lastPlan } : {}),
    };
    this.vendors[vendor] = {
      ...cur,
      accounts: { ...cur.accounts, [accountId]: next },
    };
    this.saveState();
    this.onChange?.();
    return next;
  }

  setOrder(vendor: RunnerAccountVendor, accountIds: readonly string[]): readonly string[] {
    const cur = this.vendors[vendor];
    const seen = new Set<string>();
    const nextOrder: string[] = [];
    for (const id of accountIds) {
      if (cur.accounts[id] !== undefined && !seen.has(id)) {
        seen.add(id);
        nextOrder.push(id);
      }
    }
    for (const id of cur.order) {
      if (cur.accounts[id] !== undefined && !seen.has(id)) {
        seen.add(id);
        nextOrder.push(id);
      }
    }
    this.vendors[vendor] = { ...cur, order: nextOrder };
    this.saveState();
    this.onChange?.();
    return nextOrder;
  }

  private resetAccountProbeCache(vendor: RunnerAccountVendor, accountId: string): void {
    const accountKey = `${vendor}:${accountId}`;
    this.accountGenerations.set(accountKey, (this.accountGenerations.get(accountKey) ?? 0) + 1);
    this.lastProbedUsage.delete(accountKey);
    this.lastProbedStates.delete(accountKey);
    if (vendor === 'antigravity') {
      const prefix = `${accountId}:`;
      for (const key of [...this.antigravityPlanCache.keys()]) {
        if (key.startsWith(prefix)) this.antigravityPlanCache.delete(key);
      }
    }
  }

  deleteAccount(vendor: RunnerAccountVendor, accountId: string): boolean {
    const cur = this.vendors[vendor];
    if (cur.accounts[accountId] === undefined) return false;
    const { [accountId]: _removed, ...restAccounts } = cur.accounts;
    const nextOrder = cur.order.filter((id) => id !== accountId);
    const nextActive =
      cur.activeAccountId === accountId ? (nextOrder[0] ?? null) : cur.activeAccountId;
    this.vendors[vendor] = {
      ...cur,
      activeAccountId: nextActive,
      order: nextOrder,
      accounts: restAccounts,
      systemLoginDismissed: true,
    };
    rmSync(accountDirFor(this.home, vendor, accountId), { recursive: true, force: true });
    this.resetAccountProbeCache(vendor, accountId);
    this.saveState();
    this.onChange?.();
    return true;
  }

  resolveLaunchEnv(
    vendor: RunnerAccountVendor,
    explicitAccountId?: string,
  ): { accountId: string; env: Record<string, string> } | null {
    const cur = this.vendors[vendor];
    let chosenId =
      explicitAccountId !== undefined && cur.accounts[explicitAccountId] !== undefined
        ? explicitAccountId
        : cur.activeAccountId;
    if (explicitAccountId === undefined && chosenId !== null) {
      const state = this.lastProbedStates.get(`${vendor}:${chosenId}`);
      const meta = cur.accounts[chosenId];
      if (
        state === 'signed-out' ||
        state === 'expired' ||
        state === 'unknown' ||
        meta?.paused === true
      ) {
        const healthyId = cur.order.find((id) => {
          const m = cur.accounts[id];
          if (m === undefined || m.paused) return false;
          const st = this.lastProbedStates.get(`${vendor}:${id}`);
          return st === 'signed-in';
        });
        if (healthyId !== undefined) {
          chosenId = healthyId;
        }
      }
    }
    if (chosenId === null) return null;
    return {
      accountId: chosenId,
      env: accountEnvFor(this.home, vendor, chosenId),
    };
  }

  resolveProbeEnv(vendor: RunnerAccountVendor): Record<string, string> | undefined {
    const launch = this.resolveLaunchEnv(vendor);
    if (launch === null) return undefined;
    return { ...baseVendorProbeEnv(vendor, process.env), ...launch.env };
  }

  async probeAccount(
    vendor: RunnerAccountVendor,
    meta: StoredAccountMeta,
    installation?: unknown,
    prefetchedAuth?: unknown,
  ): Promise<MachineAccountEntry> {
    const accountKey = `${vendor}:${meta.id}`;
    const startGen = (this.accountGenerations.get(accountKey) ?? 0) + 1;
    this.accountGenerations.set(accountKey, startGen);
    const isCurrentProbe = (): boolean =>
      (this.accountGenerations.get(accountKey) ?? 0) === startGen;
    const runtime = this.runtimes[vendor];
    const extraEnv = accountEnvFor(this.home, vendor, meta.id);
    const probeEnv: Record<string, string> = {
      ...baseVendorProbeEnv(vendor, process.env),
      ...extraEnv,
    };

    let inst = this.disableHostProbes ? null : installation;
    if (
      !this.disableHostProbes &&
      inst === undefined &&
      typeof runtime.installation === 'function'
    ) {
      inst = await withTimeout(
        singleFlightRuntimeProbe(runtime, 'installation', () =>
          (runtime.installation as unknown as () => Promise<unknown>)(),
        ),
        this.probeTimeoutMs,
        null,
      );
    }

    const instAvailable =
      inst !== null &&
      inst !== undefined &&
      typeof inst === 'object' &&
      'kind' in inst &&
      (inst as { kind?: unknown }).kind === 'available';

    const authPromise =
      prefetchedAuth !== undefined
        ? Promise.resolve(prefetchedAuth)
        : instAvailable && typeof runtime.authStatus === 'function'
          ? withTimeout(
              singleFlightRuntimeProbe(
                runtime,
                'authStatus',
                () =>
                  (
                    runtime.authStatus as unknown as (
                      installation: unknown,
                      opts?: { env?: Record<string, string> },
                    ) => Promise<unknown>
                  )(inst, { env: probeEnv }),
                { scopeKey: `account:${meta.id}` },
              ),
              this.probeTimeoutMs,
              null,
            ).then((res) => {
              if (vendor !== 'devin' || res !== null) return res;
              const local = probeDevinLocalAuth(probeEnv);
              return local.kind === 'logged_in' ? local : res;
            })
          : vendor === 'devin'
            ? Promise.resolve(probeDevinLocalAuth(probeEnv))
            : instAvailable && vendor === 'opencode'
              ? withTimeout(
                  this.probeOpencodeAuth(inst as AvailableInstallation, probeEnv),
                  this.probeTimeoutMs,
                  null,
                )
              : Promise.resolve(null);

    const usagePromise =
      instAvailable && typeof runtime.accountUsage === 'function'
        ? withTimeout(
            (
              runtime.accountUsage as unknown as (
                installation: unknown,
                opts?: { env?: Record<string, string> },
              ) => Promise<unknown>
            )(inst, { env: probeEnv }),
            this.probeTimeoutMs,
            null,
          )
        : Promise.resolve(null);

    const [authRaw, usageRaw] = await Promise.all([authPromise, usagePromise]);
    const nowMs = this.now();

    let state: AccountState = 'unknown';
    let identity: string | undefined;
    let plan: string | undefined;

    const auth =
      authRaw &&
      typeof authRaw === 'object' &&
      'kind' in authRaw &&
      authRaw.kind === 'ok' &&
      'value' in authRaw
        ? authRaw.value
        : authRaw;

    if (auth && typeof auth === 'object' && 'kind' in auth) {
      const a = auth as {
        kind: string;
        detail?: unknown;
        account?: { email?: string; displayName?: string; plan?: string; expiresAt?: string };
      };
      if (a.kind === 'logged_in') {
        state = 'signed-in';
        const rawId = a.account?.email ?? a.account?.displayName;
        if (typeof rawId === 'string' && rawId.trim() !== '') {
          identity = rawId.trim().slice(0, 200);
        }
        if (typeof a.account?.plan === 'string' && a.account.plan.trim() !== '') {
          plan = a.account.plan.trim().slice(0, 64);
        }
        if (typeof a.account?.expiresAt === 'string') {
          const parsed = Date.parse(a.account.expiresAt);
          if (Number.isFinite(parsed) && parsed <= nowMs) {
            state = 'expired';
          }
        }
      } else if (a.kind === 'logged_out') {
        state = 'signed-out';
      } else if (
        a.kind === 'unknown' &&
        typeof a.detail === 'string' &&
        /unreadable.*credentials|corrupt.*credentials/i.test(a.detail)
      ) {
        state = 'signed-out';
      }
    }

    let probedWindows: MachineAccountUsageWindow[] | undefined;
    if (usageRaw && typeof usageRaw === 'object') {
      const u = usageRaw as {
        kind?: string;
        plan?: string;
        email?: string;
        rateLimited?: boolean;
        windows?: Array<{
          id?: string;
          name?: string;
          label?: string;
          durationMs?: number;
          scope?: { kind?: string; name?: string };
          usedPercent?: number;
          usedRatio?: number;
          resetsAt?: string;
        }>;
      };
      if (identity === undefined && typeof u.email === 'string' && u.email.trim() !== '') {
        identity = u.email.trim().slice(0, 200);
      }
      if (plan === undefined && typeof u.plan === 'string' && u.plan.trim() !== '') {
        plan = u.plan.trim().slice(0, 64);
      }
      if (u.rateLimited === true && state === 'signed-in') {
        state = 'limited';
      }
      if (Array.isArray(u.windows) && u.windows.length > 0) {
        const windows = u.windows
          .map((w) => {
            const pct =
              typeof w.usedPercent === 'number' && Number.isFinite(w.usedPercent)
                ? w.usedPercent
                : typeof w.usedRatio === 'number' && Number.isFinite(w.usedRatio)
                  ? Math.round(w.usedRatio * 1000) / 10
                  : null;
            if (pct === null) return null;
            const id =
              typeof w.id === 'string' && w.id.trim() !== '' ? w.id.trim().slice(0, 64) : undefined;
            const roundedDuration =
              typeof w.durationMs === 'number' && Number.isFinite(w.durationMs)
                ? Math.round(w.durationMs)
                : 0;
            const durationMs = roundedDuration > 0 ? roundedDuration : undefined;
            const rawScope = w.scope;
            const scope =
              rawScope?.kind === 'account'
                ? ({ kind: 'account' } as const)
                : (rawScope?.kind === 'model' || rawScope?.kind === 'models') &&
                    typeof rawScope.name === 'string' &&
                    rawScope.name.trim() !== ''
                  ? ({ kind: rawScope.kind, name: rawScope.name.trim().slice(0, 64) } as const)
                  : undefined;
            const trimmedName = typeof w.name === 'string' ? w.name.trim() : '';
            const trimmedLabel = typeof w.label === 'string' ? w.label.trim() : '';
            const name = (id ?? (trimmedName || trimmedLabel || 'window')).slice(0, 64);
            return {
              name,
              ...(id !== undefined ? { id } : {}),
              ...(durationMs !== undefined ? { durationMs } : {}),
              ...(scope !== undefined ? { scope } : {}),
              usedPercent: Math.max(0, Math.min(100, pct)),
              ...(typeof w.resetsAt === 'string' && w.resetsAt.trim() !== ''
                ? { resetsAt: w.resetsAt.trim().slice(0, 64) }
                : {}),
            };
          })
          .filter((w): w is NonNullable<typeof w> => w !== null)
          .slice(0, 16);
        if (windows.length > 0) {
          probedWindows = windows;
        }
      }
    }

    if (
      vendor === 'antigravity' &&
      !this.disableHostProbes &&
      state === 'signed-in' &&
      identity === undefined
    ) {
      identity = probeAntigravityLocalEmail(probeEnv);
    }

    if (
      vendor === 'antigravity' &&
      !this.disableHostProbes &&
      state === 'signed-in' &&
      plan === undefined &&
      instAvailable
    ) {
      const command = (inst as { command?: unknown }).command;
      if (typeof command === 'string' && command.trim() !== '') {
        const cacheKey = `${meta.id}:${identity ?? ''}`;
        const cached = this.antigravityPlanCache.get(cacheKey);
        if (cached !== undefined && cached.expiresAt > nowMs) {
          plan = cached.plan;
        } else {
          const probedPlan = await probeAntigravityLocalPlan(command, probeEnv, {
            timeoutMs: Math.min(this.probeTimeoutMs, 4_000),
          });
          if (probedPlan !== undefined) {
            plan = probedPlan;
            if (isCurrentProbe()) {
              this.antigravityPlanCache.set(cacheKey, {
                plan: probedPlan,
                expiresAt: nowMs + 5 * 60_000,
              });
            }
          }
        }
      }
    }

    if (meta.limitedUntil !== undefined && meta.limitedUntil > nowMs && state === 'signed-in') {
      state = 'limited';
    }

    const listModelsFn = runtime.listModels;
    if (state === 'signed-in' && instAvailable && typeof listModelsFn === 'function') {
      const modelsRaw = await withTimeout(
        singleFlightRuntimeProbe(
          runtime,
          'listModels',
          () => Reflect.apply(listModelsFn, runtime, [inst, { env: probeEnv }]) as Promise<unknown>,
          { scopeKey: `account:${meta.id}` },
        ).catch(() => ({ kind: 'error' as const })),
        this.probeTimeoutMs,
        null,
      );
      if (modelsRaw !== null && modelsRaw !== undefined) {
        if (Array.isArray(modelsRaw)) {
          if (modelsRaw.length === 0) state = 'signed-out';
        } else if (typeof modelsRaw === 'object' && 'kind' in modelsRaw) {
          const res = modelsRaw as { kind?: unknown; models?: unknown };
          if (res.kind === 'ok' && Array.isArray(res.models)) {
            if (res.models.length === 0) state = 'signed-out';
          } else if (
            res.kind === 'error' ||
            res.kind === 'auth_required' ||
            res.kind === 'unauthorized'
          ) {
            state = 'signed-out';
          }
        }
      }
    }

    const currentProbe = isCurrentProbe();
    if (currentProbe) {
      const latestMeta = this.vendors[vendor].accounts[meta.id];
      if (latestMeta !== undefined) {
        if (state === 'signed-out') {
          if (latestMeta.lastIdentity !== undefined || latestMeta.lastPlan !== undefined) {
            const { lastIdentity: _li, lastPlan: _lp, ...cleaned } = latestMeta;
            this.vendors[vendor] = {
              ...this.vendors[vendor],
              accounts: { ...this.vendors[vendor].accounts, [meta.id]: cleaned },
            };
            this.saveState();
          }
        } else {
          if (identity === undefined) identity = latestMeta.lastIdentity;
          if (plan === undefined) plan = latestMeta.lastPlan;
          const nextIdentity =
            identity !== undefined && identity.trim().toLowerCase() !== 'default'
              ? identity
              : latestMeta.lastIdentity !== undefined &&
                  latestMeta.lastIdentity.trim().toLowerCase() !== 'default'
                ? latestMeta.lastIdentity
                : identity;
          const nextPlan = plan ?? latestMeta.lastPlan;
          const shouldUpgradeLabel =
            latestMeta.label.trim().toLowerCase() === 'default' &&
            nextIdentity !== undefined &&
            nextIdentity.trim() !== '' &&
            nextIdentity.trim().toLowerCase() !== 'default';
          const nextLabel = shouldUpgradeLabel ? nextIdentity : latestMeta.label;
          if (
            nextIdentity !== latestMeta.lastIdentity ||
            nextPlan !== latestMeta.lastPlan ||
            nextLabel !== latestMeta.label
          ) {
            this.vendors[vendor] = {
              ...this.vendors[vendor],
              accounts: {
                ...this.vendors[vendor].accounts,
                [meta.id]: {
                  ...latestMeta,
                  label: nextLabel,
                  ...(nextIdentity !== undefined ? { lastIdentity: nextIdentity } : {}),
                  ...(nextPlan !== undefined ? { lastPlan: nextPlan } : {}),
                },
              },
            };
            this.saveState();
          }
        }
      }
    }

    let usage: MachineAccountUsage | undefined;
    if (probedWindows !== undefined && probedWindows.length > 0) {
      const fingerprint = canonicalUsageFingerprint({
        windows: probedWindows,
        state,
        plan,
        identity,
      });
      const previous = currentProbe ? this.lastProbedUsage.get(accountKey) : undefined;
      if (previous !== undefined && previous.fingerprint === fingerprint) {
        usage = cloneUsage(previous.usage);
      } else {
        const fresh: MachineAccountUsage = {
          windows: probedWindows,
          updatedAt: Number.isFinite(nowMs) ? Math.max(0, Math.trunc(nowMs)) : 0,
        };
        if (currentProbe) {
          this.lastProbedUsage.set(accountKey, { fingerprint, usage: cloneUsage(fresh) });
        }
        usage = fresh;
      }
    } else if (currentProbe) {
      this.lastProbedUsage.delete(accountKey);
    }

    if (currentProbe) {
      this.lastProbedStates.set(accountKey, state);
    }

    const resolvedLabel = currentProbe
      ? (this.vendors[vendor].accounts[meta.id]?.label ?? meta.label)
      : meta.label;
    return {
      id: meta.id,
      label: resolvedLabel,
      ...(identity !== undefined ? { identity } : {}),
      state,
      ...(plan !== undefined ? { plan } : {}),
      ...(usage !== undefined ? { usage } : {}),
      paused: meta.paused,
      ...(meta.limitedUntil !== undefined ? { limitedUntil: meta.limitedUntil } : {}),
      ...(meta.cooldownUntil !== undefined ? { cooldownUntil: meta.cooldownUntil } : {}),
    };
  }

  async startLogin(opts: StartRunnerLoginOptions): Promise<void> {
    const { loginId, vendor, label, onEvent } = opts;
    const emit = async (ev: MachineAccountLoginEventBody): Promise<void> => {
      try {
        await onEvent(ev);
      } catch {
        // Ignore event delivery errors; login lifecycle continues or cancels cleanly.
      }
    };

    const existingId = opts.accountId?.trim();
    const isFresh = existingId === undefined || existingId === '';
    if (
      isFresh &&
      accountVendorScope(vendor) === 'single_account' &&
      this.vendors[vendor].order.length > 0
    ) {
      await emit({
        loginId,
        vendor,
        state: 'failed',
        error: `${ACCOUNT_VENDOR_NAMES[vendor]} enforces single_account scope per machine; re-authenticate or remove the existing account first.`,
      });
      return;
    }
    if (!isFresh && this.vendors[vendor].accounts[existingId] === undefined) {
      await emit({
        loginId,
        vendor,
        state: 'failed',
        error: `Account ${existingId} not found for ${vendor}`,
      });
      return;
    }

    const targetAccountId = isFresh ? `acct_${randomBytes(6).toString('hex')}` : existingId;
    const cleanupFreshDir = () => {
      if (isFresh) {
        rmSync(accountDirFor(this.home, vendor, targetAccountId), { recursive: true, force: true });
      }
    };

    await emit({ loginId, vendor, state: 'starting' });

    const runtime = this.runtimes[vendor];
    if (typeof runtime.login !== 'function') {
      cleanupFreshDir();
      await emit({
        loginId,
        vendor,
        state: 'failed',
        error: `Runtime ${vendor} does not support interactive login`,
      });
      return;
    }

    const inst =
      typeof runtime.installation === 'function'
        ? await withTimeout(
            (runtime.installation as unknown as () => Promise<unknown>)(),
            this.probeTimeoutMs,
            null,
          )
        : null;
    if (
      inst === null ||
      inst === undefined ||
      typeof inst !== 'object' ||
      !('kind' in inst) ||
      (inst as { kind?: unknown }).kind !== 'available'
    ) {
      cleanupFreshDir();
      await emit({
        loginId,
        vendor,
        state: 'failed',
        error: `${vendor} CLI is not installed on this runner`,
      });
      return;
    }

    const extraEnv = accountEnvFor(this.home, vendor, targetAccountId);
    const loginEnv: Record<string, string> = {
      ...baseVendorProbeEnv(vendor, process.env),
      ...extraEnv,
    };

    const controller = new AbortController();
    const entry: ActiveLoginEntry = { controller };
    this.activeLogins.set(loginId, entry);

    let lastUrl: string | undefined;
    let lastUserCode: string | undefined;

    const interaction: ProviderLoginInteraction = {
      signal: controller.signal,
      onEvent: (ev) => {
        if (ev.kind === 'auth_url') {
          lastUrl = ev.url;
          void emit({
            loginId,
            vendor,
            state: 'open-url',
            url: ev.url,
            ...(lastUserCode !== undefined ? { userCode: lastUserCode } : {}),
          });
        } else if (ev.kind === 'device_code') {
          lastUrl = ev.verificationUri;
          lastUserCode = ev.userCode;
          void emit({
            loginId,
            vendor,
            state: 'open-url',
            url: ev.verificationUri,
            userCode: ev.userCode,
          });
        }
      },
      prompt: (prompt) =>
        new Promise<string>((resolve, reject) => {
          if (controller.signal.aborted || prompt.signal?.aborted) {
            reject(new Error('Login cancelled'));
            return;
          }
          const onAbort = () => {
            entry.submitCode = undefined;
            entry.rejectCode = undefined;
            reject(new Error('Login cancelled'));
          };
          controller.signal.addEventListener('abort', onAbort, { once: true });
          prompt.signal?.addEventListener('abort', onAbort, { once: true });
          entry.submitCode = (code: string) => {
            controller.signal.removeEventListener('abort', onAbort);
            prompt.signal?.removeEventListener('abort', onAbort);
            entry.submitCode = undefined;
            entry.rejectCode = undefined;
            resolve(code);
          };
          entry.rejectCode = (err: Error) => {
            controller.signal.removeEventListener('abort', onAbort);
            prompt.signal?.removeEventListener('abort', onAbort);
            entry.submitCode = undefined;
            entry.rejectCode = undefined;
            reject(err);
          };
          void emit({
            loginId,
            vendor,
            state: 'enter-code',
            ...(lastUrl !== undefined ? { url: lastUrl } : {}),
            ...(lastUserCode !== undefined ? { userCode: lastUserCode } : {}),
          });
        }),
    };

    try {
      const result: LoginResult = await runtime.login(inst as AvailableInstallation, interaction, {
        env: loginEnv,
        openBrowser: false,
      });
      if (result.kind === 'logged_in') {
        this.resetAccountProbeCache(vendor, targetAccountId);
        const resolvedLabel = label?.trim() || result.account?.email?.trim();
        if (isFresh) {
          this.ensureAccount(vendor, targetAccountId, resolvedLabel);
        } else {
          const cur = this.vendors[vendor];
          const existing = cur.accounts[targetAccountId];
          if (existing !== undefined) {
            const { lastIdentity: _li, lastPlan: _lp, ...withoutCachedMeta } = existing;
            const nextMeta: StoredAccountMeta = {
              ...withoutCachedMeta,
              ...(label !== undefined && label.trim() !== '' ? { label: label.trim() } : {}),
            };
            this.vendors[vendor] = {
              ...cur,
              accounts: { ...cur.accounts, [targetAccountId]: nextMeta },
            };
            this.saveState();
          }
          this.onChange?.();
        }
        await emit({
          loginId,
          vendor,
          state: 'completed',
          accountId: targetAccountId,
        });
      } else if (result.kind === 'cancelled' || controller.signal.aborted) {
        cleanupFreshDir();
        await emit({ loginId, vendor, state: 'cancelled' });
      } else {
        cleanupFreshDir();
        await emit({
          loginId,
          vendor,
          state: 'failed',
          error: result.detail ?? result.reason ?? 'Login failed',
        });
      }
    } catch (err) {
      cleanupFreshDir();
      if (controller.signal.aborted) {
        await emit({ loginId, vendor, state: 'cancelled' });
      } else {
        await emit({
          loginId,
          vendor,
          state: 'failed',
          error: err instanceof Error ? err.message : String(err),
        });
      }
    } finally {
      this.activeLogins.delete(loginId);
    }
  }

  submitLoginCode(loginId: string, code: string): boolean {
    const entry = this.activeLogins.get(loginId);
    if (entry?.submitCode === undefined) return false;
    entry.submitCode(code);
    return true;
  }

  cancelLogin(loginId: string): boolean {
    const entry = this.activeLogins.get(loginId);
    if (entry === undefined) return false;
    entry.controller.abort();
    entry.rejectCode?.(new Error('Login cancelled'));
    return true;
  }

  /**
   * One-time import of a pre-existing signed-in native CLI login on this host into a
   * Cairn-managed account named by real identity (`authStatus` / `accountUsage`).
   * Runs at most once per vendor; signed-out native CLIs are marked imported and dropped.
   */
  async importNativeCliLoginIfNeeded(
    vendor: RunnerAccountVendor,
    installation?: unknown,
  ): Promise<boolean> {
    const res = await this.importNativeCliLoginDetailed(vendor, installation);
    return res.imported;
  }

  private async importNativeCliLoginDetailed(
    vendor: RunnerAccountVendor,
    installation?: unknown,
  ): Promise<{ imported: boolean; accountId?: string; authRaw?: unknown }> {
    const cur = this.vendors[vendor];
    if (this.disableHostProbes || cur.systemLoginDismissed === true || cur.order.length > 0) {
      return { imported: false };
    }
    ensureStandardCliPathsInEnv();
    const runtime = this.runtimes[vendor];
    const probeEnv: Record<string, string> = baseVendorProbeEnv(vendor, process.env);

    let inst = installation;
    if (inst === undefined && typeof runtime.installation === 'function') {
      inst = await withTimeout(
        singleFlightRuntimeProbe(runtime, 'installation', () =>
          (runtime.installation as unknown as () => Promise<unknown>)(),
        ),
        this.probeTimeoutMs,
        null,
      );
    }
    const instAvailable =
      inst !== null &&
      inst !== undefined &&
      typeof inst === 'object' &&
      'kind' in inst &&
      (inst as { kind?: unknown }).kind === 'available';

    const authRaw =
      instAvailable && typeof runtime.authStatus === 'function'
        ? await withTimeout(
            singleFlightRuntimeProbe(runtime, 'authStatus', () =>
              (
                runtime.authStatus as unknown as (
                  installation: unknown,
                  opts?: { env?: Record<string, string> },
                ) => Promise<unknown>
              )(inst, { env: probeEnv }),
            ),
            this.probeTimeoutMs,
            null,
          )
        : vendor === 'devin'
          ? probeDevinLocalAuth(probeEnv)
          : instAvailable && vendor === 'opencode'
            ? await withTimeout(
                this.probeOpencodeAuth(inst as AvailableInstallation, probeEnv),
                this.probeTimeoutMs,
                null,
              )
            : null;

    const auth =
      authRaw &&
      typeof authRaw === 'object' &&
      'kind' in authRaw &&
      authRaw.kind === 'ok' &&
      'value' in authRaw
        ? authRaw.value
        : authRaw;

    const loggedIn =
      auth !== null &&
      auth !== undefined &&
      typeof auth === 'object' &&
      'kind' in auth &&
      (auth as { kind?: unknown }).kind === 'logged_in';

    if (!loggedIn) {
      return { imported: false };
    }

    const authAccount = (auth as { account?: { email?: string; displayName?: string } }).account;
    let identity = authAccount?.email?.trim() || authAccount?.displayName?.trim() || undefined;
    if (identity === undefined && instAvailable && typeof runtime.accountUsage === 'function') {
      const usageRaw = await withTimeout(
        (
          runtime.accountUsage as unknown as (
            installation: unknown,
            opts?: { env?: Record<string, string> },
          ) => Promise<unknown>
        )(inst, { env: probeEnv }),
        this.probeTimeoutMs,
        null,
      );
      if (usageRaw && typeof usageRaw === 'object' && 'email' in usageRaw) {
        const email = (usageRaw as { email?: unknown }).email;
        if (typeof email === 'string' && email.trim() !== '') {
          identity = email.trim().slice(0, 200);
        }
      }
    }

    const accountId = `acct_${randomBytes(6).toString('hex')}`;
    const label = identity ?? ACCOUNT_VENDOR_NAMES[vendor];
    copyNativeCliCredentials(this.home, vendor, accountId, probeEnv);
    const latest = this.vendors[vendor];
    const meta: StoredAccountMeta = { id: accountId, label, paused: false };
    this.vendors[vendor] = {
      activeAccountId: latest.activeAccountId ?? accountId,
      order: [...latest.order, accountId],
      accounts: { ...latest.accounts, [accountId]: meta },
      importedSystemLogin: true,
    };
    this.saveState();
    this.onChange?.();
    return { imported: true, accountId, authRaw };
  }

  async snapshot(): Promise<MachineAccountsCapabilities> {
    if (!this.disableHostProbes) ensureStandardCliPathsInEnv();
    const out: Partial<Record<RunnerAccountVendor, MachineVendorAccounts>> = {};
    await Promise.all(
      RUNNER_ACCOUNT_VENDORS.map(async (vendor) => {
        const runtime = this.runtimes[vendor];
        const inst =
          !this.disableHostProbes && typeof runtime.installation === 'function'
            ? await withTimeout(
                singleFlightRuntimeProbe(runtime, 'installation', () =>
                  (runtime.installation as unknown as () => Promise<unknown>)(),
                ),
                this.probeTimeoutMs,
                null,
              )
            : null;
        const imported = await this.importNativeCliLoginDetailed(vendor, inst);
        const cur = this.vendors[vendor];
        const entries = await Promise.all(
          cur.order
            .map((id) => cur.accounts[id])
            .filter((m): m is StoredAccountMeta => m !== undefined)
            .map((meta) =>
              this.probeAccount(
                vendor,
                meta,
                inst,
                imported.imported && imported.accountId === meta.id ? imported.authRaw : undefined,
              ),
            ),
        );
        let activeAccountId = cur.activeAccountId;
        const activeEntry =
          activeAccountId !== null
            ? entries.find((entry) => entry.id === activeAccountId)
            : undefined;
        if (
          activeEntry === undefined ||
          activeEntry.state === 'signed-out' ||
          activeEntry.state === 'expired' ||
          activeEntry.state === 'unknown' ||
          activeEntry.paused
        ) {
          const healthy = entries.find((entry) => entry.state === 'signed-in' && !entry.paused);
          if (healthy !== undefined && healthy.id !== activeAccountId) {
            this.setActive(vendor, healthy.id);
            activeAccountId = healthy.id;
          }
        }
        out[vendor] = {
          activeAccountId,
          accounts: entries,
          scope: accountVendorScope(vendor),
        };
      }),
    );
    return out;
  }
}
