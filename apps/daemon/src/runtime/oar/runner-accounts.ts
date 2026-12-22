import { randomBytes } from 'node:crypto';
import {
  type Dirent,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, sep } from 'node:path';
import type { AvailableInstallation, LoginResult, Runtime } from '@botiverse/oar';
import {
  type AccountEnvOptions,
  accountDirFor,
  accountEnvFor,
  accountProbeEnvFor,
  claudeRuntime,
  createAntigravityOwnStore,
  defaultRuntimeProbeTimeoutMs,
  doubaoRuntime,
  ensureDir0700,
  ensureStandardCliPathsInEnv,
  type OpencodeAuthProbeResult,
  probeAntigravityLocalEmail,
  probeAntigravityLocalPlan,
  probeOpencodeProviderAuth,
  resolveOarHarnessRuntime,
  runtimePrimaryStoreFile,
  runtimeSecretEnvKeys,
  type ScanLoginInteraction,
  singleFlightRuntimeProbe,
} from '@cairn/oar-runtime';
import {
  ACCOUNT_VENDOR_NAMES,
  type AccountLoginMode,
  type AccountState,
  type AccountSuspension,
  accountIdentityKey,
  accountIdIdentity,
  accountSuspensionOf,
  accountVendorSignsInOncePerRunner,
  accountVendorSignsOutOnRemoval,
  everyQuotaGroupHeld,
  isRunnerOnlyAccountVendor,
  type MachineAccountEntry,
  type MachineAccountLoginEventBody,
  type MachineAccountsCapabilities,
  type MachineAccountUsage,
  type MachineAccountUsageWindow,
  type MachineVendorAccounts,
  OAR_RUNNER_ACCOUNT_VENDORS,
  type OarManagedHarnessRuntime,
  type OarRunnerAccountVendor,
  parseHttpsUrl,
  type QuotaGroup,
  type QuotaGroupHolds,
  quotaGroupHoldsSchema,
} from '@cairn/shared';
import { chmodPosixSync } from '@cairn/shared/posix-fs';
import {
  type AccountSyncBundle,
  AccountSyncError,
  type AccountSyncMaterial,
  CLAUDE_SHARE_TOKEN_FILE,
  CLAUDE_SYNC_TOKEN_FILE,
  exportOpencodeAuth,
  importOpencodeAuth,
  isClaudeSyncToken,
  isSyncableVendor,
  SYNC_MATERIAL_OF,
  type SyncableVendor,
  writeSecretInsideAccount,
} from './account-sync-material.js';
import type { SessionlessRuntime } from './sessionless.js';

export type RunnerAccountRuntime = SessionlessRuntime & Partial<Pick<Runtime, 'login' | 'logout'>>;

export function defaultRunnerAccountRuntime(vendor: RunnerAccountVendor): RunnerAccountRuntime {
  if (vendor === 'doubao') return doubaoRuntime;
  return resolveOarHarnessRuntime(
    vendor as OarManagedHarnessRuntime,
  ) as unknown as RunnerAccountRuntime;
}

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
  readonly heldAt?: number;
  readonly groupHolds?: QuotaGroupHolds;
  readonly lastIdentity?: string;
  readonly lastPlan?: string;
  readonly system?: true;
  readonly suspended?: AccountSuspension;
}

export interface StoredVendorState {
  readonly activeAccountId: string | null;
  readonly order: readonly string[];
  readonly accounts: Record<string, StoredAccountMeta>;
}

interface PersistedAccountsFile {
  readonly version: 1;
  readonly vendors: Partial<Record<RunnerAccountVendor, StoredVendorState>>;
}

export interface RunnerAccountsManagerOptions {
  readonly home: string;
  readonly hostHome?: string;
  readonly runtimes?: Partial<Record<RunnerAccountVendor, RunnerAccountRuntime>>;
  readonly probeOpencodeAuth?: (
    installation: AvailableInstallation,
    env: Record<string, string>,
  ) => Promise<OpencodeAuthProbeResult>;
  readonly disableHostProbes?: boolean;
  readonly probeTimeoutMs?: number;
  readonly usageProbeTimeoutMs?: number;
  readonly platform?: NodeJS.Platform;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
}

const DEFAULT_USAGE_PROBE_TIMEOUT_MS = 45_000;
const ACCOUNT_LOGOUT_TIMEOUT_MS = 60_000;
const HOST_LOGIN_RETRY_MS = 30_000;

function isAvailableInstallationSnapshot(inst: unknown): inst is AvailableInstallation {
  return (
    inst !== null &&
    inst !== undefined &&
    typeof inst === 'object' &&
    'kind' in inst &&
    inst.kind === 'available'
  );
}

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

function writeJsonAtomic0600(filePath: string, value: unknown): void {
  ensureDir0700(join(filePath, '..'));
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`;
  writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  try {
    chmodPosixSync(tmpPath, 0o600);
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
      ...(meta.system === true ? { system: true as const } : {}),
      label: typeof meta.label === 'string' && meta.label.trim() !== '' ? meta.label.trim() : id,
      paused: meta.paused === true,
      ...(typeof meta.limitedUntil === 'number' ? { limitedUntil: meta.limitedUntil } : {}),
      ...(typeof meta.cooldownUntil === 'number' ? { cooldownUntil: meta.cooldownUntil } : {}),
      ...(typeof meta.heldAt === 'number' ? { heldAt: meta.heldAt } : {}),
      ...(quotaGroupHoldsSchema.safeParse(meta.groupHolds).success && meta.groupHolds !== undefined
        ? { groupHolds: meta.groupHolds }
        : {}),
      ...(typeof meta.lastIdentity === 'string' && meta.lastIdentity.trim() !== ''
        ? { lastIdentity: meta.lastIdentity.trim().slice(0, 200) }
        : {}),
      ...(typeof meta.lastPlan === 'string' && meta.lastPlan.trim() !== ''
        ? { lastPlan: meta.lastPlan.trim().slice(0, 64) }
        : {}),
      ...(storedSuspension(meta.suspended) !== undefined
        ? { suspended: storedSuspension(meta.suspended) }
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
  return {
    state: { activeAccountId, order, accounts },
    migrated,
  };
}

function patchedQuotaHolds(
  existing: StoredAccountMeta,
  patch: {
    limitedUntil?: number | null;
    cooldownUntil?: number | null;
    quotaGroup?: QuotaGroup;
  },
  now: number,
): Pick<StoredAccountMeta, 'limitedUntil' | 'cooldownUntil' | 'heldAt' | 'groupHolds'> {
  const apply = (current: number | undefined, incoming: number | null | undefined) =>
    incoming === null ? undefined : (incoming ?? current);
  const group = patch.quotaGroup;
  const target = group === undefined ? existing : (existing.groupHolds?.[group] ?? {});
  const limitedUntil = apply(target.limitedUntil, patch.limitedUntil);
  const cooldownUntil = apply(target.cooldownUntil, patch.cooldownUntil);
  const setsHold =
    typeof patch.limitedUntil === 'number' || typeof patch.cooldownUntil === 'number';
  const heldAt = setsHold ? now : target.heldAt;
  const hold = {
    ...(limitedUntil !== undefined ? { limitedUntil } : {}),
    ...(cooldownUntil !== undefined ? { cooldownUntil } : {}),
    ...(heldAt !== undefined && (limitedUntil !== undefined || cooldownUntil !== undefined)
      ? { heldAt }
      : {}),
  };
  if (group === undefined) {
    return {
      ...hold,
      ...(existing.groupHolds !== undefined ? { groupHolds: existing.groupHolds } : {}),
    };
  }
  const groupHolds: QuotaGroupHolds = { ...existing.groupHolds };
  if (Object.keys(hold).length === 0) delete groupHolds[group];
  else groupHolds[group] = hold;
  return {
    ...(existing.limitedUntil !== undefined ? { limitedUntil: existing.limitedUntil } : {}),
    ...(existing.cooldownUntil !== undefined ? { cooldownUntil: existing.cooldownUntil } : {}),
    ...(existing.heldAt !== undefined ? { heldAt: existing.heldAt } : {}),
    ...(Object.keys(groupHolds).length > 0 ? { groupHolds } : {}),
  };
}

function sameIdentity(a: string | undefined, b: string | undefined): boolean {
  if (a === undefined || b === undefined) return false;
  const left = a.trim().toLowerCase();
  return left !== '' && left === b.trim().toLowerCase();
}

function isHostLogin(
  vendor: RunnerAccountVendor,
  hostIdentity: string | undefined,
  meta: StoredAccountMeta,
): boolean {
  if (hostIdentity !== undefined) {
    return sameIdentity(hostIdentity, meta.lastIdentity ?? meta.label);
  }
  return meta.lastIdentity === undefined && meta.label === ACCOUNT_VENDOR_NAMES[vendor];
}

const AUTH_REJECTION =
  /\b(401|403)\b|unauthori[sz]ed|unauthenticated|not (logged|signed) in|(authentication|login|sign-?in) required|credentials? (were |was )?(rejected|revoked|invalid|expired)|(token|session) (is |was |has )?(expired|revoked|invalid)/i;

function storedSuspension(raw: unknown): AccountSuspension | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const appealUrl = parseHttpsUrl((raw as { appealUrl?: unknown }).appealUrl)?.href;
  return appealUrl === undefined ? {} : { appealUrl };
}

function errorText(error: unknown): string {
  const messages: string[] = [];
  for (let cur: unknown = error; messages.length < 8 && cur !== undefined; ) {
    if (cur instanceof Error) {
      messages.push(cur.message);
      cur = cur.cause;
    } else {
      if (typeof cur === 'string') messages.push(cur);
      break;
    }
  }
  return messages.join(' ');
}

function isAuthRejection(error: unknown): boolean {
  const seen = new Set<unknown>();
  for (let cur: unknown = error; cur instanceof Error && !seen.has(cur); cur = cur.cause) {
    seen.add(cur);
    if (AUTH_REJECTION.test(cur.message)) return true;
  }
  return false;
}

type StateReason =
  | 'ok'
  | 'expired'
  | 'limited'
  | 'logged-out'
  | 'auth-rejected'
  | 'empty-models'
  | 'timeout'
  | 'network'
  | 'cli-crash'
  | 'no-cli'
  | 'suspended';

const TIMEOUT_FAILURE = /timed? ?out|ETIMEDOUT|TimeoutError/i;
const NETWORK_FAILURE =
  /ECONN|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|fetch failed|network|socket/i;

function failureReason(error: unknown): 'timeout' | 'network' | 'cli-crash' {
  const messages: string[] = [];
  for (let cur: unknown = error; cur instanceof Error && messages.length < 8; cur = cur.cause) {
    messages.push(cur.message);
  }
  const text = messages.join(' ');
  if (TIMEOUT_FAILURE.test(text)) return 'timeout';
  if (NETWORK_FAILURE.test(text)) return 'network';
  return 'cli-crash';
}

const ACCOUNT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

function unlinkSymlinksInsideDir(rootDir: string): void {
  let entries: Dirent[];
  try {
    entries = readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const fullPath = join(rootDir, entry.name);
    if (entry.isSymbolicLink()) {
      try {
        unlinkSync(fullPath);
      } catch {}
    } else if (entry.isDirectory()) {
      unlinkSymlinksInsideDir(fullPath);
    }
  }
}

export function removeAccountDirInsideStore(
  home: string,
  vendor: RunnerAccountVendor,
  accountId: string,
): boolean {
  if (!ACCOUNT_ID_PATTERN.test(accountId)) return false;
  const dir = accountDirFor(home, vendor, accountId);
  try {
    lstatSync(dir);
  } catch {
    return false;
  }
  let realRoot: string;
  let realDir: string;
  try {
    realRoot = realpathSync(join(home, 'accounts', vendor));
    realDir = realpathSync(dir);
  } catch {
    return false;
  }
  const rootCmp = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot;
  const dirCmp = process.platform === 'win32' ? realDir.toLowerCase() : realDir;
  if (dirCmp === rootCmp || !dirCmp.startsWith(`${rootCmp}${sep}`)) return false;
  unlinkSymlinksInsideDir(realDir);
  try {
    rmSync(realDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    return false;
  }
  return true;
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

const DEVIN_CLI_KEY_LINE = /^\s*windsurf_api_key\s*=\s*(?:"([^"]*)"|'([^']*)')\s*$/;

function holdsDevinCliKey(raw: string): boolean {
  return raw.split(/\r?\n/).some((line) => {
    const match = DEVIN_CLI_KEY_LINE.exec(line);
    return (match?.[1] ?? match?.[2] ?? '').trim() !== '';
  });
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
    return holdsDevinCliKey(readFileSync(credPath, 'utf8'))
      ? { kind: 'logged_in' }
      : { kind: 'logged_out' };
  } catch {
    return { kind: 'logged_out' };
  }
}

export { probeAntigravityLocalEmail, probeAntigravityLocalPlan };

export function isRunnerAccountVendor(vendor: string): vendor is RunnerAccountVendor {
  return (RUNNER_ACCOUNT_VENDORS as readonly string[]).includes(vendor);
}

function stripEnvKeys(
  env: Readonly<Record<string, string | undefined>>,
  keys: readonly string[],
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (platform === 'win32') {
    const upperToCanonical = new Map<string, string>();
    for (const key of keys) {
      upperToCanonical.set(key.toUpperCase(), key);
    }
    const matchedCanonical = new Set<string>();
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) continue;
      const canonical = upperToCanonical.get(key.toUpperCase());
      if (canonical !== undefined) {
        matchedCanonical.add(canonical);
        continue;
      }
      out[key] = value;
    }
    for (const canonical of matchedCanonical) {
      out[canonical] = '';
    }
    return out;
  }
  const stripped = new Set<string>(keys);
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (stripped.has(key)) {
      out[key] = '';
      continue;
    }
    out[key] = value;
  }
  return out;
}

function baseVendorProbeEnv(
  vendor: RunnerAccountVendor,
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  if (vendor === 'claude') return stripEnvKeys(env, CLAUDE_STRIPPED_ENV_KEYS, platform);
  if (vendor === 'codebuddy') return stripEnvKeys(env, CODEBUDDY_STRIPPED_ENV_KEYS, platform);
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/** OAR's answer when a CLI starts the platform's browser itself and the runner cannot suppress it (agy, Grok on Windows). */
function cliMustOpenItsOwnBrowser(result: LoginResult): boolean {
  return result.kind === 'unsupported' && result.reason === 'browser_suppression_unavailable';
}

export interface StartRunnerLoginOptions {
  readonly loginId: string;
  readonly vendor: RunnerAccountVendor;
  readonly label?: string;
  readonly accountId?: string;
  readonly mode?: AccountLoginMode;
  readonly onEvent: (event: MachineAccountLoginEventBody) => void | Promise<void>;
}

interface ActiveLoginEntry {
  readonly vendor: RunnerAccountVendor;
  readonly controller: AbortController;
  readonly ended: Promise<void>;
  submitCode?: (code: string) => void;
  rejectCode?: (err: Error) => void;
}

function accountDisplayName(
  account: { displayName?: string; plan?: string } | undefined,
): string | undefined {
  const name = account?.displayName?.trim();
  return name !== undefined &&
    name !== '' &&
    name.toLowerCase() !== account?.plan?.trim().toLowerCase()
    ? name
    : undefined;
}

function accountIdIdentityOf(account: { accountId?: string } | undefined): string | undefined {
  const id = account?.accountId?.trim();
  return id === undefined || id === '' ? undefined : accountIdIdentity(id);
}

function withoutLastIdentity<T extends { lastIdentity?: string }>(
  meta: T,
): Omit<T, 'lastIdentity'> {
  const { lastIdentity: _dropped, ...rest } = meta;
  return rest;
}

export class AccountStillSignedInError extends Error {
  override readonly name = 'AccountStillSignedInError';
}

export class RunnerAccountsManager {
  private readonly home: string;
  private readonly hostHome: string | undefined;
  private readonly statePath: string;
  private readonly runtimes: Record<RunnerAccountVendor, RunnerAccountRuntime>;
  private readonly probeOpencodeAuth: (
    installation: AvailableInstallation,
    env: Record<string, string>,
  ) => Promise<OpencodeAuthProbeResult>;
  private readonly disableHostProbes: boolean;
  private readonly platform: NodeJS.Platform;
  private readonly probeTimeoutMs: number;
  private readonly usageProbeTimeoutMs: number;
  private readonly now: () => number;
  private readonly changeListeners = new Set<() => void>();
  private readonly hostLogins = new Map<RunnerAccountVendor, { identity?: string }>();
  private readonly hostLoginRetries = new Set<RunnerAccountVendor>();
  private readonly hostLoginSeenOut = new Set<RunnerAccountVendor>();
  private readonly activeLogins = new Map<string, ActiveLoginEntry>();
  private readonly pendingSignOuts = new Map<RunnerAccountVendor, Promise<unknown>>();
  private readonly hostMigrated = new Set<RunnerAccountVendor>();
  private readonly lastProbedStates = new Map<string, AccountState>();
  private readonly lastLoggedStates = new Map<string, AccountState>();
  private readonly log: ((line: string) => void) | undefined;
  private readonly lastProbedUsage = new Map<string, ProbedUsageRecord>();
  private readonly accountGenerations = new Map<string, number>();
  private readonly antigravityPlanCache = new Map<string, { plan: string; expiresAt: number }>();
  private vendors: Record<RunnerAccountVendor, StoredVendorState>;

  constructor(options: RunnerAccountsManagerOptions) {
    this.home = options.home;
    this.hostHome = options.hostHome;
    this.statePath = join(options.home, 'accounts', 'state.json');
    this.disableHostProbes = options.disableHostProbes === true;
    this.platform = options.platform ?? process.platform;
    this.probeTimeoutMs = options.probeTimeoutMs ?? defaultRuntimeProbeTimeoutMs(this.platform);
    this.usageProbeTimeoutMs = options.usageProbeTimeoutMs ?? DEFAULT_USAGE_PROBE_TIMEOUT_MS;
    this.now = options.now ?? (() => Date.now());
    this.log = options.log;
    this.probeOpencodeAuth =
      options.probeOpencodeAuth ??
      ((installation, env) =>
        probeOpencodeProviderAuth(installation, { env, timeoutMs: this.probeTimeoutMs }));
    this.runtimes = Object.fromEntries(
      RUNNER_ACCOUNT_VENDORS.map((vendor) => [
        vendor,
        options.runtimes?.[vendor] ?? defaultRunnerAccountRuntime(vendor),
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

  watch(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  private notifyChange(): void {
    for (const listener of this.changeListeners) listener();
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
    const envOptions = this.accountEnvOptions();
    ensureDir0700(accountDirFor(this.home, vendor, accountId));
    if (vendor === 'antigravity') createAntigravityOwnStore(this.home, accountId, envOptions);
    accountEnvFor(this.home, vendor, accountId, envOptions);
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
    this.notifyChange();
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
    this.notifyChange();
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
      quotaGroup?: QuotaGroup;
      suspended?: AccountSuspension;
    },
  ): StoredAccountMeta {
    const cur = this.vendors[vendor];
    const existing = cur.accounts[accountId];
    if (existing === undefined) {
      throw new Error(`Account ${accountId} not found for vendor ${vendor}`);
    }
    const holds = patchedQuotaHolds(existing, patch, Date.now());
    const next: StoredAccountMeta = {
      id: existing.id,
      label:
        patch.label !== undefined && patch.label.trim() !== ''
          ? patch.label.trim()
          : existing.label,
      paused: patch.paused !== undefined ? patch.paused : existing.paused,
      ...holds,
      ...(existing.system === true ? { system: true as const } : {}),
      ...(existing.lastIdentity !== undefined ? { lastIdentity: existing.lastIdentity } : {}),
      ...(existing.lastPlan !== undefined ? { lastPlan: existing.lastPlan } : {}),
      ...((patch.suspended ?? existing.suspended) !== undefined
        ? { suspended: patch.suspended ?? existing.suspended }
        : {}),
    };
    this.vendors[vendor] = {
      ...cur,
      accounts: { ...cur.accounts, [accountId]: next },
    };
    this.saveState();
    this.notifyChange();
    if (patch.suspended !== undefined && existing.suspended === undefined) {
      this.log?.(`[accounts] ${vendor} ${accountId} disabled by its provider`);
    }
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
    this.notifyChange();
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

  async deleteAccount(
    vendor: RunnerAccountVendor,
    accountId: string,
    scope: { readonly everywhere?: boolean } = {},
  ): Promise<boolean> {
    const before = this.vendors[vendor];
    const meta = before.accounts[accountId];
    if (meta === undefined) return false;
    const cliEnv = this.accountCliEnv(vendor, accountId);
    const sharedLogin = Object.keys(this.syncedTokenEnv(vendor, accountId)).length > 0;
    const hostLogin = meta.system === true || accountVendorSignsInOncePerRunner(vendor);
    const signsOut = !sharedLogin && (hostLogin || scope.everywhere === true);
    const { [accountId]: _removed, ...restAccounts } = before.accounts;
    const nextOrder = before.order.filter((id) => id !== accountId);
    this.vendors[vendor] = {
      ...before,
      activeAccountId:
        before.activeAccountId === accountId ? (nextOrder[0] ?? null) : before.activeAccountId,
      order: nextOrder,
      accounts: restAccounts,
    };
    this.saveState();
    this.notifyChange();

    const signingOut = signsOut
      ? this.signOutAccount(vendor, cliEnv)
      : Promise.resolve({ kind: 'not-signed-out-here' as const });
    this.pendingSignOuts.set(vendor, signingOut);
    const signOut = await signingOut.finally(() => {
      if (this.pendingSignOuts.get(vendor) === signingOut) this.pendingSignOuts.delete(vendor);
    });
    if (signOut.kind === 'failed' && hostLogin) {
      const latest = this.vendors[vendor];
      const order = [...latest.order];
      order.splice(Math.min(before.order.indexOf(accountId), order.length), 0, accountId);
      this.vendors[vendor] = {
        ...latest,
        activeAccountId:
          before.activeAccountId === accountId || latest.activeAccountId === null
            ? accountId
            : latest.activeAccountId,
        order,
        accounts: { ...latest.accounts, [accountId]: meta },
      };
      this.saveState();
      this.notifyChange();
      throw new AccountStillSignedInError(
        `${ACCOUNT_VENDOR_NAMES[vendor]} is still signed in on this runner, so the account stays: ${signOut.detail}`,
      );
    }
    removeAccountDirInsideStore(this.home, vendor, accountId);
    this.resetAccountProbeCache(vendor, accountId);
    return true;
  }

  private async signOutAccount(
    vendor: RunnerAccountVendor,
    env: Record<string, string>,
  ): Promise<{ kind: 'signed-out' | 'not-signed-out-here' } | { kind: 'failed'; detail: string }> {
    const runtime = this.runtimes[vendor];
    const logout = runtime.logout;
    const installation = runtime.installation;
    if (
      this.disableHostProbes ||
      !accountVendorSignsOutOnRemoval(vendor) ||
      logout === undefined ||
      installation === undefined
    ) {
      return { kind: 'not-signed-out-here' };
    }
    ensureStandardCliPathsInEnv(process.env, { platform: this.platform });
    const inst = await withTimeout(
      installation.call(runtime, { timeoutMs: this.probeTimeoutMs }),
      this.probeTimeoutMs,
      null,
    );
    if (!isAvailableInstallationSnapshot(inst)) return { kind: 'not-signed-out-here' };
    const result = await withTimeout(
      logout.call(runtime, inst, { env, timeoutMs: ACCOUNT_LOGOUT_TIMEOUT_MS }),
      ACCOUNT_LOGOUT_TIMEOUT_MS + this.probeTimeoutMs,
      null,
    );
    if (result?.kind === 'logged_out') return { kind: 'signed-out' };
    if (result?.kind === 'unsupported') return { kind: 'not-signed-out-here' };
    return {
      kind: 'failed',
      detail: result?.detail ?? result?.reason ?? 'its logout did not answer',
    };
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
      env: this.accountLaunchEnv(vendor, chosenId),
    };
  }

  resolveProbeEnv(vendor: RunnerAccountVendor): Record<string, string> | undefined {
    const launch = this.resolveLaunchEnv(vendor);
    if (launch === null) return undefined;
    return {
      ...baseVendorProbeEnv(vendor, process.env, this.platform),
      ...this.accountProbeEnv(vendor, launch.accountId),
    };
  }

  private accountEnvOptions(): AccountEnvOptions | undefined {
    return this.hostHome !== undefined ? { hostHome: this.hostHome } : undefined;
  }

  private accountLaunchEnv(vendor: RunnerAccountVendor, accountId: string): Record<string, string> {
    return this.vendors[vendor].accounts[accountId]?.system === true
      ? {}
      : {
          ...accountEnvFor(this.home, vendor, accountId, this.accountEnvOptions()),
          ...this.syncedTokenEnv(vendor, accountId),
        };
  }

  private accountProbeEnv(vendor: RunnerAccountVendor, accountId: string): Record<string, string> {
    return this.vendors[vendor].accounts[accountId]?.system === true
      ? {}
      : {
          ...accountProbeEnvFor(this.home, vendor, accountId, this.accountEnvOptions()),
          ...this.syncedTokenEnv(vendor, accountId),
        };
  }

  private readClaudeTokenFile(accountId: string, file: string): string | undefined {
    try {
      const token = readFileSync(
        join(accountDirFor(this.home, 'claude', accountId), file),
        'utf8',
      ).trim();
      return isClaudeSyncToken(token) ? token : undefined;
    } catch {
      return undefined;
    }
  }

  private syncedTokenEnv(vendor: RunnerAccountVendor, accountId: string): Record<string, string> {
    if (vendor !== 'claude') return {};
    const token = this.readClaudeTokenFile(accountId, CLAUDE_SYNC_TOKEN_FILE);
    return token === undefined ? {} : { CLAUDE_CODE_OAUTH_TOKEN: token };
  }

  keepClaudeShareToken(accountId: string, token: string): void {
    if (!isClaudeSyncToken(token) || this.vendors.claude.accounts[accountId] === undefined) {
      throw new AccountSyncError('source-signed-out');
    }
    const dir = this.syncAccountDir('claude', accountId);
    writeSecretInsideAccount(dir, join(dir, CLAUDE_SHARE_TOKEN_FILE), `${token}\n`);
  }

  private syncAccountDir(vendor: RunnerAccountVendor, accountId: string): string {
    if (!ACCOUNT_ID_PATTERN.test(accountId)) throw new AccountSyncError('check-failed');
    const root = join(this.home, 'accounts', vendor);
    const dir = accountDirFor(this.home, vendor, accountId);
    ensureDir0700(root);
    ensureDir0700(dir);
    if (!realpathSync(dir).startsWith(`${realpathSync(root)}${sep}`)) {
      throw new AccountSyncError('check-failed');
    }
    return dir;
  }

  async installedCommand(vendor: RunnerAccountVendor): Promise<string | null> {
    ensureStandardCliPathsInEnv(process.env, { platform: this.platform });
    const runtime = this.runtimes[vendor];
    const installFn = runtime.installation;
    if (typeof installFn !== 'function') return null;
    const inst = await withTimeout(
      singleFlightRuntimeProbe(runtime, 'installation', () =>
        installFn.call(runtime, { timeoutMs: this.probeTimeoutMs }),
      ),
      this.probeTimeoutMs,
      null,
    );
    return isAvailableInstallationSnapshot(inst) && inst.via === 'executable' ? inst.command : null;
  }

  vendorEnvFor(vendor: RunnerAccountVendor): Record<string, string> {
    return baseVendorProbeEnv(vendor, process.env, this.platform);
  }

  async exportForSync(vendor: RunnerAccountVendor, accountId: string): Promise<AccountSyncBundle> {
    if (!isSyncableVendor(vendor)) throw new AccountSyncError('check-failed');
    const meta = this.vendors[vendor].accounts[accountId];
    if (meta === undefined) throw new AccountSyncError('source-signed-out');
    const env = { ...this.vendorEnvFor(vendor), ...this.accountProbeEnv(vendor, accountId) };
    const material = await this.readSyncMaterial(vendor, accountId, env);
    return {
      v: 1,
      label: meta.label.slice(0, 120),
      ...(meta.lastIdentity !== undefined ? { identity: meta.lastIdentity.slice(0, 200) } : {}),
      material,
    };
  }

  private async readSyncMaterial(
    vendor: SyncableVendor,
    accountId: string,
    env: Record<string, string>,
  ): Promise<AccountSyncMaterial> {
    if (vendor === 'claude') {
      const token =
        this.readClaudeTokenFile(accountId, CLAUDE_SHARE_TOKEN_FILE) ??
        this.readClaudeTokenFile(accountId, CLAUDE_SYNC_TOKEN_FILE);
      if (token === undefined) throw new AccountSyncError('source-signed-out');
      return { kind: 'claude-token', token };
    }
    if (vendor === 'devin') {
      let toml: string;
      try {
        toml = readFileSync(devinCredentialsPathForEnv(env), 'utf8');
      } catch {
        throw new AccountSyncError('source-signed-out');
      }
      if (!holdsDevinCliKey(toml)) throw new AccountSyncError('source-signed-out');
      return { kind: 'devin-credentials', toml };
    }
    const command = await this.installedCommand('opencode');
    if (command === null) throw new AccountSyncError('source-signed-out');
    return { kind: 'opencode-auth', export: await exportOpencodeAuth(command, env) };
  }

  async importFromSync(
    vendor: RunnerAccountVendor,
    accountId: string,
    bundle: AccountSyncBundle,
  ): Promise<void> {
    if (!isSyncableVendor(vendor) || bundle.material.kind !== SYNC_MATERIAL_OF[vendor]) {
      throw new AccountSyncError('check-failed');
    }
    if (!ACCOUNT_ID_PATTERN.test(accountId)) throw new AccountSyncError('check-failed');
    const existing = this.vendors[vendor].accounts[accountId];
    if (existing?.system === true) throw new AccountSyncError('check-failed');
    const fresh = existing === undefined;
    try {
      const dir = this.syncAccountDir(vendor, accountId);
      const env = accountProbeEnvFor(this.home, vendor, accountId, this.accountEnvOptions());
      await this.writeSyncMaterial(vendor, dir, env, bundle.material);
      if (fresh) {
        const cur = this.vendors[vendor];
        const meta: StoredAccountMeta = {
          id: accountId,
          label: bundle.label,
          paused: false,
          ...(bundle.identity !== undefined ? { lastIdentity: bundle.identity } : {}),
        };
        this.vendors[vendor] = {
          ...cur,
          activeAccountId: cur.activeAccountId ?? accountId,
          order: [...cur.order, accountId],
          accounts: { ...cur.accounts, [accountId]: meta },
        };
        this.saveState();
      } else {
        this.resetAccountProbeCache(vendor, accountId);
      }
      const meta = this.vendors[vendor].accounts[accountId];
      if (meta === undefined) throw new AccountSyncError('check-failed');
      const entry = await this.probeAccount(vendor, meta);
      if (entry.state !== 'signed-in' && entry.state !== 'limited') {
        throw new AccountSyncError('check-failed');
      }
    } catch (error) {
      if (fresh) this.forgetSyncedAccount(vendor, accountId);
      throw error instanceof AccountSyncError ? error : new AccountSyncError('check-failed');
    }
    this.notifyChange();
  }

  private async writeSyncMaterial(
    vendor: SyncableVendor,
    dir: string,
    env: Record<string, string>,
    material: AccountSyncMaterial,
  ): Promise<void> {
    if (material.kind === 'claude-token') {
      writeSecretInsideAccount(dir, join(dir, CLAUDE_SYNC_TOKEN_FILE), `${material.token}\n`);
      return;
    }
    if (material.kind === 'devin-credentials') {
      writeSecretInsideAccount(dir, devinCredentialsPathForEnv(env), material.toml);
      return;
    }
    const command = await this.installedCommand(vendor);
    if (command === null) throw new AccountSyncError('check-failed');
    await importOpencodeAuth(command, { ...this.vendorEnvFor(vendor), ...env }, material.export);
  }

  private forgetSyncedAccount(vendor: RunnerAccountVendor, accountId: string): void {
    const cur = this.vendors[vendor];
    if (cur.accounts[accountId] !== undefined) {
      const { [accountId]: _dropped, ...accounts } = cur.accounts;
      const order = cur.order.filter((id) => id !== accountId);
      this.vendors[vendor] = {
        ...cur,
        accounts,
        order,
        activeAccountId:
          cur.activeAccountId === accountId ? (order[0] ?? null) : cur.activeAccountId,
      };
      this.saveState();
    }
    removeAccountDirInsideStore(this.home, vendor, accountId);
    this.resetAccountProbeCache(vendor, accountId);
  }

  private accountCliEnv(vendor: RunnerAccountVendor, accountId: string): Record<string, string> {
    return {
      ...baseVendorProbeEnv(vendor, process.env, this.platform),
      ...this.accountProbeEnv(vendor, accountId),
    };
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
    const probeEnv = this.accountCliEnv(vendor, meta.id);

    const installFn = runtime.installation;
    let inst = this.disableHostProbes ? null : installation;
    if (!this.disableHostProbes && inst === undefined && typeof installFn === 'function') {
      inst = await withTimeout(
        singleFlightRuntimeProbe(runtime, 'installation', () =>
          installFn.call(runtime, { timeoutMs: this.probeTimeoutMs }),
        ),
        this.probeTimeoutMs,
        null,
      );
    }

    const availableInst = isAvailableInstallationSnapshot(inst) ? inst : null;
    const instAvailable = availableInst !== null;
    const authStatusFn = runtime.authStatus;

    const authBudgetMs =
      typeof runtime.accountUsage === 'function' ? this.usageProbeTimeoutMs : this.probeTimeoutMs;

    const authPromise =
      prefetchedAuth !== undefined
        ? Promise.resolve(prefetchedAuth)
        : availableInst !== null && typeof authStatusFn === 'function'
          ? withTimeout(
              singleFlightRuntimeProbe(
                runtime,
                'authStatus',
                () =>
                  authStatusFn.call(runtime, availableInst, {
                    env: probeEnv,
                    timeoutMs: authBudgetMs,
                  }),
                { scopeKey: `account:${meta.id}`, maxInFlightMs: authBudgetMs },
              ),
              authBudgetMs,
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

    const probeFailures: unknown[] = [];
    const noteFailure = (error: unknown): never => {
      probeFailures.push(error);
      throw error;
    };
    const usagePromise =
      instAvailable && typeof runtime.accountUsage === 'function'
        ? withTimeout(
            (
              runtime.accountUsage as unknown as (
                installation: unknown,
                opts?: { env?: Record<string, string>; timeoutMs?: number },
              ) => Promise<unknown>
            )(inst, { env: probeEnv, timeoutMs: this.usageProbeTimeoutMs }).catch(noteFailure),
            this.usageProbeTimeoutMs,
            null,
          )
        : Promise.resolve(null);

    const [authRaw, usageRaw] = await Promise.all([authPromise, usagePromise]);
    const nowMs = this.now();

    let state: AccountState = 'unknown';
    let reason: StateReason =
      authRaw === null || authRaw === undefined
        ? availableInst === null
          ? 'no-cli'
          : 'timeout'
        : 'cli-crash';
    let identity: string | undefined;
    let idIdentity: string | undefined;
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
        account?: {
          email?: string;
          displayName?: string;
          accountId?: string;
          plan?: string;
          expiresAt?: string;
        };
      };
      if (a.kind === 'logged_in') {
        state = 'signed-in';
        reason = 'ok';
        const rawId = a.account?.email ?? accountDisplayName(a.account);
        if (typeof rawId === 'string' && rawId.trim() !== '') {
          identity = rawId.trim().slice(0, 200);
        }
        idIdentity = accountIdIdentityOf(a.account);
        if (typeof a.account?.plan === 'string' && a.account.plan.trim() !== '') {
          plan = a.account.plan.trim().slice(0, 64);
        }
        if (typeof a.account?.expiresAt === 'string') {
          const parsed = Date.parse(a.account.expiresAt);
          if (Number.isFinite(parsed) && parsed <= nowMs) {
            state = 'expired';
            reason = 'expired';
          }
        }
      } else if (a.kind === 'logged_out') {
        state = 'signed-out';
        reason = 'logged-out';
      } else if (a.kind === 'unknown' && typeof a.detail === 'string') {
        reason = failureReason(new Error(a.detail));
        probeFailures.push(a.detail);
      }
      if (
        a.kind === 'unknown' &&
        typeof a.detail === 'string' &&
        /unreadable.*credentials|corrupt.*credentials/i.test(a.detail)
      ) {
        state = 'signed-out';
        reason = 'logged-out';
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
        reason = 'limited';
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

    if (everyQuotaGroupHeld(meta, nowMs) && state === 'signed-in') {
      state = 'limited';
      reason = 'limited';
    }

    const listModelsFn = runtime.listModels;
    if (state === 'signed-in' && availableInst !== null && typeof listModelsFn === 'function') {
      const modelsRaw = await withTimeout(
        singleFlightRuntimeProbe(
          runtime,
          'listModels',
          () =>
            listModelsFn.call(runtime, availableInst, {
              env: probeEnv,
              timeoutMs: this.probeTimeoutMs,
            }),
          { scopeKey: `account:${meta.id}`, maxInFlightMs: this.probeTimeoutMs },
        ).catch((error: unknown) => {
          probeFailures.push(error);
          return isAuthRejection(error) ? { kind: 'unauthorized' as const } : null;
        }),
        this.probeTimeoutMs,
        null,
      );
      if (modelsRaw !== null && modelsRaw !== undefined) {
        if (Array.isArray(modelsRaw)) {
          if (modelsRaw.length === 0) {
            state = 'signed-out';
            reason = 'empty-models';
          }
        } else if (typeof modelsRaw === 'object' && 'kind' in modelsRaw) {
          const res = modelsRaw as { kind?: unknown; models?: unknown };
          if (res.kind === 'ok' && Array.isArray(res.models)) {
            if (res.models.length === 0) {
              state = 'signed-out';
              reason = 'empty-models';
            }
          } else if (
            res.kind === 'error' ||
            res.kind === 'auth_required' ||
            res.kind === 'unauthorized' ||
            res.kind === 'unauthenticated'
          ) {
            state = 'signed-out';
            reason = res.kind === 'error' ? 'cli-crash' : 'auth-rejected';
            probeFailures.push(JSON.stringify(res));
          }
        }
      }
    }

    const seenSuspension = probeFailures
      .map((failure) => accountSuspensionOf(vendor, errorText(failure)))
      .find((found) => found !== null);
    const suspended = seenSuspension ?? this.vendors[vendor].accounts[meta.id]?.suspended;
    if (suspended !== undefined) {
      state = 'suspended';
      reason = 'suspended';
    }

    const currentProbe = isCurrentProbe();
    if (currentProbe) {
      const latestMeta = this.vendors[vendor].accounts[meta.id];
      if (seenSuspension !== undefined && latestMeta !== undefined && !latestMeta.suspended) {
        this.vendors[vendor] = {
          ...this.vendors[vendor],
          accounts: {
            ...this.vendors[vendor].accounts,
            [meta.id]: { ...latestMeta, suspended: seenSuspension },
          },
        };
        this.saveState();
        this.log?.(`[accounts] ${vendor} ${meta.id} disabled by its provider`);
      }
    }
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
          const storedIdentity = accountDisplayName({
            displayName: latestMeta.lastIdentity,
            plan: plan ?? latestMeta.lastPlan,
          });
          if (identity === undefined) identity = storedIdentity ?? idIdentity;
          if (plan === undefined) plan = latestMeta.lastPlan;
          const nextIdentity =
            identity !== undefined && identity.trim().toLowerCase() !== 'default'
              ? identity
              : storedIdentity !== undefined && storedIdentity.trim().toLowerCase() !== 'default'
                ? storedIdentity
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
                  ...withoutLastIdentity(latestMeta),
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

    if (identity === undefined) identity = idIdentity;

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
      const previous = this.lastLoggedStates.get(accountKey);
      if (previous !== state) {
        this.lastLoggedStates.set(accountKey, state);
        this.log?.(
          `[accounts] ${vendor} ${meta.id} ${previous ?? 'unseen'} -> ${state} (${reason})`,
        );
      }
    }

    const resolvedLabel = currentProbe
      ? (this.vendors[vendor].accounts[meta.id]?.label ?? meta.label)
      : meta.label;
    return {
      id: meta.id,
      label: resolvedLabel,
      ...(identity !== undefined ? { identity } : {}),
      state,
      ...(suspended?.appealUrl !== undefined ? { appealUrl: suspended.appealUrl } : {}),
      ...(meta.system === true || accountVendorSignsInOncePerRunner(vendor)
        ? { hostLogin: true as const }
        : {}),
      ...(plan !== undefined ? { plan } : {}),
      ...(usage !== undefined ? { usage } : {}),
      paused: meta.paused,
      ...(meta.limitedUntil !== undefined ? { limitedUntil: meta.limitedUntil } : {}),
      ...(meta.cooldownUntil !== undefined ? { cooldownUntil: meta.cooldownUntil } : {}),
      ...(meta.heldAt !== undefined ? { heldAt: meta.heldAt } : {}),
      ...(meta.groupHolds !== undefined ? { groupHolds: meta.groupHolds } : {}),
    };
  }

  private clearSuspension(vendor: RunnerAccountVendor, accountId: string): void {
    const cur = this.vendors[vendor];
    const existing = cur.accounts[accountId];
    if (existing?.suspended === undefined) return;
    const { suspended: _suspended, ...rest } = existing;
    this.vendors[vendor] = { ...cur, accounts: { ...cur.accounts, [accountId]: rest } };
    this.saveState();
  }

  async startLogin(opts: StartRunnerLoginOptions): Promise<void> {
    const { loginId, vendor, label, onEvent } = opts;
    await this.pendingSignOuts.get(vendor);
    const emit = async (ev: MachineAccountLoginEventBody): Promise<void> => {
      try {
        await onEvent(ev);
      } catch {
        // Ignore event delivery errors; login lifecycle continues or cancels cleanly.
      }
    };

    const existingId = opts.accountId?.trim();
    const isFresh = existingId === undefined || existingId === '';
    if (!isFresh && this.vendors[vendor].accounts[existingId] === undefined) {
      await emit({
        loginId,
        vendor,
        state: 'failed',
        error: `Account ${existingId} not found for ${vendor}`,
      });
      return;
    }

    if (!isFresh) {
      const meta = this.vendors[vendor].accounts[existingId];
      const host = await this.probeHostLogin(vendor);
      if (
        meta !== undefined &&
        host.loggedIn &&
        (meta.system === true || isHostLogin(vendor, host.identity, meta))
      ) {
        this.clearSuspension(vendor, existingId);
        if (meta.system === true) {
          this.resetAccountProbeCache(vendor, existingId);
          this.notifyChange();
        } else {
          this.adoptAccountAsSystemLogin(vendor, existingId);
        }
        await emit({ loginId, vendor, state: 'completed', accountId: existingId });
        return;
      }
    }

    if (isFresh && opts.mode === 'import') {
      const imported = await this.importHostLogin(vendor);
      await emit(
        imported === null
          ? {
              loginId,
              vendor,
              state: 'failed',
              error: `No signed-in ${ACCOUNT_VENDOR_NAMES[vendor]} login was found on this runner`,
            }
          : { loginId, vendor, state: 'completed', accountId: imported },
      );
      return;
    }

    if (
      isFresh &&
      accountVendorSignsInOncePerRunner(vendor) &&
      this.vendors[vendor].order.length > 0
    ) {
      if (opts.mode !== 'replace') {
        await emit({
          loginId,
          vendor,
          state: 'failed',
          error: `${ACCOUNT_VENDOR_NAMES[vendor]} keeps one sign-in per runner, and this runner already has it`,
        });
        return;
      }
      try {
        for (const meta of this.listVendorAccounts(vendor)) {
          await this.deleteAccount(vendor, meta.id);
        }
      } catch (err) {
        await emit({
          loginId,
          vendor,
          state: 'failed',
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }
    }

    const targetAccountId = isFresh ? `acct_${randomBytes(6).toString('hex')}` : existingId;
    const cleanupFreshDir = () => {
      if (isFresh) {
        removeAccountDirInsideStore(this.home, vendor, targetAccountId);
      }
    };

    if (isFresh && vendor === 'antigravity') {
      createAntigravityOwnStore(this.home, targetAccountId, this.accountEnvOptions());
    }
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

    ensureStandardCliPathsInEnv(process.env, { platform: this.platform });
    const startInstallFn = runtime.installation;
    const inst =
      typeof startInstallFn === 'function'
        ? await withTimeout(
            startInstallFn.call(runtime, { timeoutMs: this.probeTimeoutMs }),
            this.probeTimeoutMs,
            null,
          )
        : null;
    if (!isAvailableInstallationSnapshot(inst)) {
      cleanupFreshDir();
      await emit({
        loginId,
        vendor,
        state: 'failed',
        error: `${vendor} CLI is not installed on this runner`,
      });
      return;
    }

    const loginEnv = this.accountCliEnv(vendor, targetAccountId);

    const unfinished = [...this.activeLogins].filter(([, active]) => active.vendor === vendor);
    for (const [unfinishedId] of unfinished) this.cancelLogin(unfinishedId);
    await Promise.all(unfinished.map(([, active]) => active.ended));

    const controller = new AbortController();
    let endLogin = () => {};
    const ended = new Promise<void>((resolve) => {
      endLogin = resolve;
    });
    const entry: ActiveLoginEntry = { vendor, controller, ended };
    this.activeLogins.set(loginId, entry);

    let lastUrl: string | undefined;
    let lastUserCode: string | undefined;

    const interaction: ScanLoginInteraction = {
      signal: controller.signal,
      onScan: (qr) => {
        void emit({ loginId, vendor, state: 'scan', qr });
      },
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
      const login = runtime.login;
      const signIn = (openBrowser: boolean) =>
        login.call(runtime, inst as AvailableInstallation, interaction, {
          env: loginEnv,
          openBrowser,
        });
      const quiet: LoginResult = await signIn(false);
      const result: LoginResult = cliMustOpenItsOwnBrowser(quiet) ? await signIn(true) : quiet;
      if (result.kind === 'logged_in') {
        this.resetAccountProbeCache(vendor, targetAccountId);
        const resolvedLabel =
          label?.trim() ||
          result.account?.email?.trim() ||
          (accountVendorSignsInOncePerRunner(vendor) ? ACCOUNT_VENDOR_NAMES[vendor] : undefined);
        const twinId = isFresh
          ? await this.signedInTwinOf(vendor, targetAccountId, result, inst)
          : null;
        if (twinId !== null) {
          cleanupFreshDir();
          await emit({ loginId, vendor, state: 'completed', accountId: twinId });
          return;
        }
        if (isFresh) {
          this.ensureAccount(vendor, targetAccountId, resolvedLabel);
        } else {
          const cur = this.vendors[vendor];
          const existing = cur.accounts[targetAccountId];
          if (existing !== undefined) {
            const {
              lastIdentity: _li,
              lastPlan: _lp,
              suspended: _suspended,
              ...withoutCachedMeta
            } = existing;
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
          this.notifyChange();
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
      endLogin();
    }
  }

  private async signedInTwinOf(
    vendor: RunnerAccountVendor,
    freshId: string,
    result: LoginResult,
    installation: unknown,
  ): Promise<string | null> {
    const probed = await this.probeHostLogin(vendor, installation, {
      env: this.accountCliEnv(vendor, freshId),
      scopeKey: `account:${freshId}`,
    });
    const signedIn = result.kind === 'logged_in' ? result.account : undefined;
    const identity = signedIn?.email?.trim() || probed.identity;
    if (identity === undefined || identity.trim() === '') return null;
    const plan = signedIn?.plan?.trim() || probed.plan;
    const targetKey = accountIdentityKey({ id: '', identity, label: identity });
    for (const meta of this.listVendorAccounts(vendor)) {
      const entry = await this.probeAccount(vendor, meta, installation);
      if (entry.state !== 'signed-in' && entry.state !== 'limited') continue;
      const held = entry.identity ?? meta.lastIdentity ?? meta.label;
      if (
        accountIdentityKey({
          id: meta.id,
          identity: entry.identity ?? meta.lastIdentity,
          label: held,
        }) !== targetKey
      ) {
        continue;
      }
      const heldPlan = entry.plan ?? meta.lastPlan;
      if (plan !== undefined && heldPlan !== undefined && plan !== heldPlan) continue;
      return meta.id;
    }
    return null;
  }

  private deduplicateVendorAccounts(
    vendor: RunnerAccountVendor,
    entries: readonly MachineAccountEntry[],
  ): readonly MachineAccountEntry[] {
    const cur = this.vendors[vendor];
    const groups = new Map<string, MachineAccountEntry[]>();
    for (const entry of entries) {
      if (entry.state !== 'signed-in' && entry.state !== 'limited') continue;
      const meta = cur.accounts[entry.id];
      if (meta === undefined) continue;
      const rawIdentity = entry.identity?.trim() || meta.lastIdentity?.trim();
      if (rawIdentity === undefined || rawIdentity === '') continue;
      const key = `${accountIdentityKey({ id: entry.id, identity: rawIdentity, label: entry.label })} ${entry.plan ?? meta.lastPlan ?? ''}`;
      const list = groups.get(key) ?? [];
      list.push(entry);
      groups.set(key, list);
    }
    const dropped = new Set<string>();
    const winnerFor = new Map<string, string>();
    for (const list of groups.values()) {
      if (list.length < 2) continue;
      const winner = list.find((e) => cur.accounts[e.id]?.system === true) ?? list[0];
      if (winner === undefined) continue;
      for (const entry of list) {
        if (entry.id !== winner.id) {
          dropped.add(entry.id);
          winnerFor.set(entry.id, winner.id);
        }
      }
    }
    if (dropped.size === 0) return entries;
    const nextAccounts = { ...cur.accounts };
    for (const id of dropped) {
      delete nextAccounts[id];
      removeAccountDirInsideStore(this.home, vendor, id);
      this.resetAccountProbeCache(vendor, id);
    }
    const nextOrder = cur.order.filter((id) => !dropped.has(id));
    const remappedActive =
      cur.activeAccountId !== null && dropped.has(cur.activeAccountId)
        ? (winnerFor.get(cur.activeAccountId) ?? nextOrder[0] ?? null)
        : cur.activeAccountId;
    this.vendors[vendor] = {
      activeAccountId:
        remappedActive !== null && nextAccounts[remappedActive] !== undefined
          ? remappedActive
          : (nextOrder[0] ?? null),
      order: nextOrder,
      accounts: nextAccounts,
    };
    this.saveState();
    this.notifyChange();
    return entries.filter((entry) => !dropped.has(entry.id));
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

  private adoptAccountAsSystemLogin(vendor: RunnerAccountVendor, accountId: string): void {
    const cur = this.vendors[vendor];
    const meta = cur.accounts[accountId];
    if (meta === undefined) return;
    this.vendors[vendor] = {
      ...cur,
      accounts: { ...cur.accounts, [accountId]: { ...meta, system: true } },
    };
    removeAccountDirInsideStore(this.home, vendor, accountId);
    this.resetAccountProbeCache(vendor, accountId);
    this.saveState();
    this.notifyChange();
  }

  private async migrateCopiesToSystemLogin(
    vendor: RunnerAccountVendor,
    installation: unknown,
  ): Promise<void> {
    if (this.hostMigrated.has(vendor)) return;
    this.hostMigrated.add(vendor);
    const accounts = this.listVendorAccounts(vendor);
    for (const meta of accounts) {
      if (meta.system === true) removeAccountDirInsideStore(this.home, vendor, meta.id);
    }
    const copies = accounts.filter((m) => m.system !== true);
    if (copies.length === 0) return;
    const host = await this.probeHostLogin(vendor, installation);
    if (!host.loggedIn) return;
    if (accounts.some((m) => m.system === true)) return;
    const copy = copies.find((meta) => isHostLogin(vendor, host.identity, meta));
    if (copy !== undefined) this.adoptAccountAsSystemLogin(vendor, copy.id);
  }

  private async probeHostLogin(
    vendor: RunnerAccountVendor,
    installation?: unknown,
    account?: { env: Record<string, string>; scopeKey: string },
  ): Promise<{
    loggedIn: boolean;
    signedOut?: boolean;
    reason?: string;
    identity?: string;
    plan?: string;
    authRaw?: unknown;
  }> {
    if (this.disableHostProbes) return { loggedIn: false };
    ensureStandardCliPathsInEnv(process.env, { platform: this.platform });
    const runtime = this.runtimes[vendor];
    const probeEnv: Record<string, string> =
      account?.env ?? baseVendorProbeEnv(vendor, process.env, this.platform);

    const installFn = runtime.installation;
    let inst = installation;
    if (inst === undefined && typeof installFn === 'function') {
      inst = await withTimeout(
        singleFlightRuntimeProbe(runtime, 'installation', () =>
          installFn.call(runtime, { timeoutMs: this.probeTimeoutMs }),
        ),
        this.probeTimeoutMs,
        null,
      );
    }
    const availableInst = isAvailableInstallationSnapshot(inst) ? inst : null;
    const authStatusFn = runtime.authStatus;

    const authBudgetMs =
      typeof runtime.accountUsage === 'function' ? this.usageProbeTimeoutMs : this.probeTimeoutMs;
    const authRaw: unknown =
      availableInst !== null && typeof authStatusFn === 'function'
        ? await withTimeout(
            singleFlightRuntimeProbe(
              runtime,
              'authStatus',
              () =>
                authStatusFn.call(runtime, availableInst, {
                  env: probeEnv,
                  timeoutMs: authBudgetMs,
                }),
              account !== undefined
                ? { scopeKey: account.scopeKey, maxInFlightMs: authBudgetMs }
                : undefined,
            ).catch(() => null),
            authBudgetMs,
            null,
          )
        : vendor === 'devin'
          ? probeDevinLocalAuth(probeEnv)
          : availableInst !== null && vendor === 'opencode'
            ? await withTimeout(
                this.probeOpencodeAuth(availableInst, probeEnv),
                this.probeTimeoutMs,
                null,
              )
            : null;

    const auth =
      authRaw &&
      typeof authRaw === 'object' &&
      'kind' in authRaw &&
      (authRaw as { kind?: unknown }).kind === 'ok' &&
      'value' in authRaw
        ? (authRaw as { value?: unknown }).value
        : authRaw;

    const loggedIn =
      auth !== null &&
      auth !== undefined &&
      typeof auth === 'object' &&
      'kind' in auth &&
      (auth as { kind?: unknown }).kind === 'logged_in';

    if (!loggedIn) {
      const notInstalled =
        typeof inst === 'object' &&
        inst !== null &&
        (inst as { kind?: unknown }).kind === 'not_found';
      const signedOut =
        (typeof auth === 'object' &&
          auth !== null &&
          (auth as { kind?: unknown }).kind === 'logged_out') ||
        (notInstalled && (auth === null || auth === undefined));
      const reason =
        availableInst === null
          ? `installation ${inst === null || inst === undefined ? 'timed out' : String((inst as { code?: unknown; kind?: unknown }).code ?? (inst as { kind?: unknown }).kind)}`
          : auth === null || auth === undefined
            ? 'auth status timed out'
            : `auth status ${String((auth as { kind?: unknown }).kind)}`;
      return { loggedIn: false, signedOut, reason };
    }

    const authAccount = (
      auth as {
        account?: { email?: string; displayName?: string; accountId?: string; plan?: string };
      }
    ).account;
    let identity = authAccount?.email?.trim() || accountDisplayName(authAccount) || undefined;
    if (identity === undefined && vendor === 'antigravity') {
      identity = probeAntigravityLocalEmail(probeEnv);
    }
    const accountUsageFn = runtime.accountUsage;
    if (identity === undefined && availableInst !== null && typeof accountUsageFn === 'function') {
      const usageRaw = await withTimeout(
        accountUsageFn.call(runtime, availableInst, { env: probeEnv }),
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
    const plan = authAccount?.plan?.trim();
    return {
      loggedIn: true,
      identity: identity ?? accountIdIdentityOf(authAccount),
      ...(plan ? { plan } : {}),
      authRaw,
    };
  }

  private async detectHostLogin(
    vendor: RunnerAccountVendor,
    installation?: unknown,
  ): Promise<{ identity?: string } | null> {
    if (this.disableHostProbes) return null;
    const accounts = this.listVendorAccounts(vendor);
    const hostLoginHeld =
      accounts.some((meta) => meta.system === true) ||
      (accountVendorSignsInOncePerRunner(vendor) && accounts.length > 0);
    if (hostLoginHeld) return null;
    const host = this.hostLoginOf(vendor, await this.probeHostLogin(vendor, installation));
    if (host === null) return null;
    return accounts.some((meta) => isHostLogin(vendor, host.identity, meta)) ? null : host;
  }

  /**
   * The last answer the host CLI gave about its login. A probe that times out or cannot tell (a CLI busy under load)
   * keeps that answer and asks again soon; only a CLI that says it is signed out drops it.
   */
  private hostLoginOf(
    vendor: RunnerAccountVendor,
    host: { loggedIn: boolean; signedOut?: boolean; reason?: string; identity?: string },
  ): { identity?: string } | null {
    if (host.loggedIn) {
      const found = host.identity !== undefined ? { identity: host.identity } : {};
      if (!this.hostLogins.has(vendor)) this.log?.(`[accounts] ${vendor} host login found`);
      this.hostLogins.set(vendor, found);
      return found;
    }
    if (host.signedOut === true) {
      if (this.hostLogins.delete(vendor) || !this.hostLoginSeenOut.has(vendor))
        this.log?.(`[accounts] ${vendor} host login none (${host.reason ?? 'signed out'})`);
      this.hostLoginSeenOut.add(vendor);
      return null;
    }
    const known = this.hostLogins.get(vendor);
    if (known === undefined && !this.hostLoginRetries.has(vendor)) {
      this.log?.(
        `[accounts] ${vendor} host login unclear (${host.reason ?? 'no answer'}); asking again in ${HOST_LOGIN_RETRY_MS / 1000}s`,
      );
      this.hostLoginRetries.add(vendor);
      setTimeout(() => {
        this.hostLoginRetries.delete(vendor);
        this.notifyChange();
      }, HOST_LOGIN_RETRY_MS).unref?.();
    }
    return known ?? null;
  }

  async importHostLogin(vendor: RunnerAccountVendor): Promise<string | null> {
    if (this.disableHostProbes) return null;
    const host = this.hostLoginOf(vendor, await this.probeHostLogin(vendor));
    if (host === null) return null;
    const cur = this.vendors[vendor];
    const holder = cur.order
      .map((id) => cur.accounts[id])
      .find(
        (meta) =>
          meta !== undefined &&
          (meta.system === true ||
            accountVendorSignsInOncePerRunner(vendor) ||
            isHostLogin(vendor, host.identity, meta)),
      );
    if (holder !== undefined) {
      if (holder.system !== true) this.adoptAccountAsSystemLogin(vendor, holder.id);
      return holder.id;
    }
    const accountId = `acct_${randomBytes(6).toString('hex')}`;
    const meta: StoredAccountMeta = {
      id: accountId,
      label: host.identity ?? ACCOUNT_VENDOR_NAMES[vendor],
      paused: false,
      system: true,
    };
    this.vendors[vendor] = {
      activeAccountId: cur.activeAccountId ?? accountId,
      order: [...cur.order, accountId],
      accounts: { ...cur.accounts, [accountId]: meta },
    };
    this.resetAccountProbeCache(vendor, accountId);
    this.saveState();
    this.notifyChange();
    return accountId;
  }

  async snapshot(): Promise<MachineAccountsCapabilities> {
    if (!this.disableHostProbes) {
      ensureStandardCliPathsInEnv(process.env, { platform: this.platform });
    }
    const vendorEntries = await Promise.all(
      RUNNER_ACCOUNT_VENDORS.map(async (vendor) => {
        const runtime = this.runtimes[vendor];
        const installFn = runtime.installation;
        const inst =
          !this.disableHostProbes && typeof installFn === 'function'
            ? await withTimeout(
                singleFlightRuntimeProbe(runtime, 'installation', () =>
                  installFn.call(runtime, { timeoutMs: this.probeTimeoutMs }),
                ),
                this.probeTimeoutMs,
                null,
              )
            : null;
        if (
          isRunnerOnlyAccountVendor(vendor) &&
          !isAvailableInstallationSnapshot(inst) &&
          this.vendors[vendor].order.length === 0
        ) {
          return null;
        }
        await this.migrateCopiesToSystemLogin(vendor, inst);
        const detected = await this.detectHostLogin(vendor, inst);
        const cur = this.vendors[vendor];
        const probedEntries = await Promise.all(
          cur.order
            .map((id) => cur.accounts[id])
            .filter((m): m is StoredAccountMeta => m !== undefined)
            .map((meta) => this.probeAccount(vendor, meta, inst)),
        );
        const entries = this.deduplicateVendorAccounts(vendor, probedEntries);
        let activeAccountId = this.vendors[vendor].activeAccountId;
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
        return [
          vendor,
          {
            activeAccountId,
            accounts: entries,
            canSignIn: typeof runtime.login === 'function',
            ...(detected !== null
              ? {
                  detected: detected.identity !== undefined ? { identity: detected.identity } : {},
                }
              : {}),
          },
        ] as [RunnerAccountVendor, MachineVendorAccounts];
      }),
    );
    const out: Partial<Record<RunnerAccountVendor, MachineVendorAccounts>> = {};
    for (const entry of vendorEntries) {
      if (entry === null) continue;
      const [vendor, data] = entry;
      out[vendor] = data;
    }
    return out;
  }
}
