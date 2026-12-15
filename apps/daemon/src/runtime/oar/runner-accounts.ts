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
import { DatabaseSync } from 'node:sqlite';
import {
  type AvailableInstallation,
  antigravityRuntime,
  codexRuntime,
  type LoginResult,
  type ProviderLoginInteraction,
  type Runtime,
} from '@botiverse/oar';
import {
  claudeRuntime,
  copyRuntimeNativeCredentials,
  devinRuntime,
  opencodeRuntime,
  probeAntigravityLocalEmail,
  runtimePrimaryStoreFile,
  runtimeSecretEnvKeys,
  singleFlightRuntimeProbe,
} from '@cairn/oar-runtime';
import {
  ACCOUNT_VENDOR_NAMES,
  type AccountState,
  type AccountVendor,
  accountVendorScope,
  type MachineAccountEntry,
  type MachineAccountLoginEventBody,
  type MachineAccountsCapabilities,
  type MachineAccountUsage,
  type MachineVendorAccounts,
} from '@cairn/shared';
import type { SessionlessRuntime } from './sessionless.js';

export type RunnerAccountRuntime = SessionlessRuntime & Partial<Pick<Runtime, 'login'>>;

export const RUNNER_ACCOUNT_VENDORS = [
  'claude',
  'codex',
  'devin',
  'opencode',
  'antigravity',
] as const satisfies readonly AccountVendor[];
export type RunnerAccountVendor = (typeof RUNNER_ACCOUNT_VENDORS)[number];

/** Env vars stripped when launching Claude workers so the active account dir is authoritative. */
export const CLAUDE_STRIPPED_ENV_KEYS: readonly string[] = runtimeSecretEnvKeys(claudeRuntime);

export interface StoredAccountMeta {
  readonly id: string;
  readonly label: string;
  readonly paused: boolean;
  readonly limitedUntil?: number;
  readonly cooldownUntil?: number;
}

export interface StoredVendorState {
  readonly activeAccountId: string | null;
  readonly order: readonly string[];
  readonly accounts: Record<string, StoredAccountMeta>;
  readonly importedSystemLogin?: boolean;
}

interface PersistedAccountsFile {
  readonly version: 1;
  readonly vendors: Partial<Record<RunnerAccountVendor, StoredVendorState>>;
}

export interface RunnerAccountsManagerOptions {
  readonly home: string;
  readonly runtimes?: Partial<Record<RunnerAccountVendor, RunnerAccountRuntime>>;
  readonly disableHostProbes?: boolean;
  readonly probeTimeoutMs?: number;
  readonly now?: () => number;
  readonly onChange?: () => void;
}

const DEFAULT_PROBE_TIMEOUT_MS = 10_000;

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
  return {
    state: { activeAccountId, order, accounts, importedSystemLogin },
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
      copyRuntimeNativeCredentials(devinRuntime, env, targetEnv, userHome);
      break;
    }
    case 'opencode': {
      const targetEnv = accountEnvFor(home, vendor, accountId);
      copyRuntimeNativeCredentials(opencodeRuntime, env, targetEnv, userHome);
      const srcAuth = runtimePrimaryStoreFile(opencodeRuntime, env, userHome);
      const dstAuth = runtimePrimaryStoreFile(opencodeRuntime, targetEnv, userHome);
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

const STATIC_DEVIN_ACCOUNT_ID = 'static-devin';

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
  const resolved = runtimePrimaryStoreFile(devinRuntime, env);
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

function probeOpenCodeLocalAuth(
  probeEnv: Readonly<Record<string, string>>,
  nowMs: number,
): {
  kind: 'logged_in' | 'logged_out';
  account?: { email?: string; displayName?: string; plan?: string; expiresAt?: string };
} {
  const authPath = runtimePrimaryStoreFile(opencodeRuntime, probeEnv);
  if (authPath === null) return { kind: 'logged_out' };
  const opencodeDir = dirname(authPath);

  // 1. Check OpenCode v2.4+ SQLite store (`opencode.db`: `credential` and `account` tables).
  const dbPath = join(opencodeDir, 'opencode.db');
  if (existsSync(dbPath)) {
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(dbPath, { open: true, readOnly: true });
      const tables = new Set(
        (
          db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{
            name?: string;
          }>
        )
          .map((row) => row.name)
          .filter((name): name is string => typeof name === 'string'),
      );
      if (tables.has('credential')) {
        const rows = db
          .prepare('SELECT integration_id, label, value, active FROM credential WHERE active = 1')
          .all() as Array<{
          integration_id?: string;
          label?: string;
          value?: string;
          active?: number;
        }>;
        for (const row of rows) {
          let parsed: Record<string, unknown> = {};
          if (typeof row.value === 'string') {
            try {
              const raw = JSON.parse(row.value);
              if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
                parsed = raw as Record<string, unknown>;
              }
            } catch {
              // Non-JSON value; presence of active row still counts as credentialed.
            }
          }
          const expires =
            typeof parsed.expires === 'number' && Number.isFinite(parsed.expires)
              ? parsed.expires
              : undefined;
          const hasRefresh = typeof parsed.refresh === 'string' && parsed.refresh.trim() !== '';
          const expiresIso =
            expires !== undefined && expires > 0 && !hasRefresh && expires <= nowMs
              ? new Date(expires).toISOString()
              : undefined;
          const email =
            typeof parsed.email === 'string' && parsed.email.trim() !== ''
              ? parsed.email.trim()
              : undefined;
          const displayName =
            typeof row.label === 'string' && row.label.trim() !== ''
              ? row.label.trim()
              : typeof row.integration_id === 'string'
                ? row.integration_id
                : undefined;
          return {
            kind: 'logged_in',
            account: {
              ...(email !== undefined ? { email } : {}),
              ...(displayName !== undefined ? { displayName } : {}),
              ...(expiresIso !== undefined ? { expiresAt: expiresIso } : {}),
            },
          };
        }
      }
      if (tables.has('account')) {
        const acctRows = db
          .prepare('SELECT email, access_token, refresh_token, token_expiry FROM account')
          .all() as Array<{
          email?: string;
          access_token?: string;
          refresh_token?: string;
          token_expiry?: number;
        }>;
        for (const acct of acctRows) {
          if (
            (typeof acct.access_token === 'string' && acct.access_token.trim() !== '') ||
            (typeof acct.refresh_token === 'string' && acct.refresh_token.trim() !== '')
          ) {
            const hasRefresh =
              typeof acct.refresh_token === 'string' && acct.refresh_token.trim() !== '';
            const expiresIso =
              typeof acct.token_expiry === 'number' &&
              acct.token_expiry > 0 &&
              !hasRefresh &&
              acct.token_expiry <= nowMs
                ? new Date(acct.token_expiry).toISOString()
                : undefined;
            return {
              kind: 'logged_in',
              account: {
                ...(typeof acct.email === 'string' && acct.email.trim() !== ''
                  ? { email: acct.email.trim() }
                  : {}),
                ...(expiresIso !== undefined ? { expiresAt: expiresIso } : {}),
              },
            };
          }
        }
      }
    } catch {
      // Fall through to auth.json check if SQLite database is locked or uninitialized.
    } finally {
      try {
        db?.close();
      } catch {}
    }
  }

  if (existsSync(authPath)) {
    try {
      const parsed = JSON.parse(readFileSync(authPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [providerId, rawEntry] of Object.entries(parsed as Record<string, unknown>)) {
          if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue;
          const entry = rawEntry as Record<string, unknown>;
          const hasToken =
            (typeof entry.access === 'string' && entry.access.trim() !== '') ||
            (typeof entry.key === 'string' && entry.key.trim() !== '') ||
            (typeof entry.token === 'string' && entry.token.trim() !== '') ||
            (typeof entry.refresh === 'string' && entry.refresh.trim() !== '');
          if (!hasToken) continue;
          const expires =
            typeof entry.expires === 'number' && Number.isFinite(entry.expires)
              ? entry.expires
              : undefined;
          const hasRefresh = typeof entry.refresh === 'string' && entry.refresh.trim() !== '';
          const expiresIso =
            expires !== undefined && expires > 0 && !hasRefresh && expires <= nowMs
              ? new Date(expires).toISOString()
              : undefined;
          return {
            kind: 'logged_in',
            account: {
              ...(typeof entry.email === 'string' && entry.email.trim() !== ''
                ? { email: entry.email.trim() }
                : { displayName: providerId }),
              ...(expiresIso !== undefined ? { expiresAt: expiresIso } : {}),
            },
          };
        }
      }
    } catch {
      // Malformed auth.json treated as logged out.
    }
  }

  return { kind: 'logged_out' };
}

export { probeAntigravityLocalEmail };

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
    case 'devin':
    case 'opencode': {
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
    case 'antigravity':
      return { CAIRN_ANTIGRAVITY_ACCOUNT_DIR: dir };
  }
}

export function stripClaudeAuthEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  const stripped = new Set<string>(CLAUDE_STRIPPED_ENV_KEYS);
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || stripped.has(key)) continue;
    out[key] = value;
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
  private readonly disableHostProbes: boolean;
  private readonly probeTimeoutMs: number;
  private readonly now: () => number;
  private readonly onChange?: () => void;
  private readonly activeLogins = new Map<string, ActiveLoginEntry>();
  private readonly lastProbedStates = new Map<string, AccountState>();
  private vendors: Record<RunnerAccountVendor, StoredVendorState>;

  constructor(options: RunnerAccountsManagerOptions) {
    this.home = options.home;
    this.statePath = join(options.home, 'accounts', 'state.json');
    this.disableHostProbes = options.disableHostProbes === true;
    this.probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    this.now = options.now ?? (() => Date.now());
    this.onChange = options.onChange;
    this.runtimes = {
      claude: options.runtimes?.claude ?? (claudeRuntime as unknown as RunnerAccountRuntime),
      codex: options.runtimes?.codex ?? (codexRuntime as unknown as RunnerAccountRuntime),
      devin: options.runtimes?.devin ?? (devinRuntime as unknown as RunnerAccountRuntime),
      opencode: options.runtimes?.opencode ?? (opencodeRuntime as unknown as RunnerAccountRuntime),
      antigravity:
        options.runtimes?.antigravity ?? (antigravityRuntime as unknown as RunnerAccountRuntime),
    };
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
    const claude = normalizeVendorState(parsed?.vendors?.claude);
    const codex = normalizeVendorState(parsed?.vendors?.codex);
    const devin = normalizeVendorState(parsed?.vendors?.devin);
    const opencode = normalizeVendorState(parsed?.vendors?.opencode);
    const antigravity = normalizeVendorState(parsed?.vendors?.antigravity);
    return {
      vendors: {
        claude: claude.state,
        codex: codex.state,
        devin: devin.state,
        opencode: opencode.state,
        antigravity: antigravity.state,
      },
      migrated:
        claude.migrated ||
        codex.migrated ||
        devin.migrated ||
        opencode.migrated ||
        antigravity.migrated,
    };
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
    };
    rmSync(accountDirFor(this.home, vendor, accountId), { recursive: true, force: true });
    this.saveState();
    this.onChange?.();
    return true;
  }

  /**
   * Materializes a migrated static Devin token into the runner's devin account
   * directory as `credentials.toml` (0600), matching Orca's static Devin copy.
   */
  seedDevinStaticToken(rawToken: string, label?: string): boolean {
    const clean = extractDevinStaticToken(rawToken);
    if (!clean) return false;
    const extraEnv = accountEnvFor(this.home, 'devin', STATIC_DEVIN_ACCOUNT_ID);
    const credPath = devinCredentialsPathForEnv(extraEnv);
    const desired = `api_token = ${JSON.stringify(clean)}\n`;
    let changed = false;
    let existing = '';
    if (existsSync(credPath)) {
      try {
        existing = readFileSync(credPath, 'utf8');
      } catch {
        existing = '';
      }
    }
    if (existing !== desired) {
      ensureDir0700(join(credPath, '..'));
      const tmpPath = `${credPath}.tmp-${process.pid}-${Date.now()}`;
      writeFileSync(tmpPath, desired, { mode: 0o600 });
      try {
        chmodSync(tmpPath, 0o600);
      } catch {
        // Best-effort on filesystems without POSIX modes.
      }
      renameSync(tmpPath, credPath);
      changed = true;
    }
    const hadAccount = this.vendors.devin.accounts[STATIC_DEVIN_ACCOUNT_ID] !== undefined;
    this.ensureAccount('devin', STATIC_DEVIN_ACCOUNT_ID, label?.trim() || 'Devin');
    if (!hadAccount) changed = true;

    const activeId = this.vendors.devin.activeAccountId;
    if (activeId === null) {
      this.setActive('devin', STATIC_DEVIN_ACCOUNT_ID);
      changed = true;
    } else if (activeId !== STATIC_DEVIN_ACCOUNT_ID) {
      const activeEnv = accountEnvFor(this.home, 'devin', activeId);
      const activeCredState = probeDevinLocalAuth({
        ...(process.env as Record<string, string>),
        ...activeEnv,
      });
      if (activeCredState.kind !== 'logged_in') {
        this.setActive('devin', STATIC_DEVIN_ACCOUNT_ID);
        changed = true;
      }
    }
    return changed;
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
      if (state === 'signed-out' || state === 'expired' || meta?.paused === true) {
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
    return vendor === 'claude'
      ? { ...stripClaudeAuthEnv(process.env), ...launch.env }
      : { ...(process.env as Record<string, string>), ...launch.env };
  }

  async probeAccount(
    vendor: RunnerAccountVendor,
    meta: StoredAccountMeta,
    installation?: unknown,
    prefetchedAuth?: unknown,
  ): Promise<MachineAccountEntry> {
    const runtime = this.runtimes[vendor];
    const extraEnv = accountEnvFor(this.home, vendor, meta.id);
    const probeEnv: Record<string, string> =
      vendor === 'claude'
        ? { ...stripClaudeAuthEnv(process.env), ...extraEnv }
        : { ...(process.env as Record<string, string>), ...extraEnv };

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
              if (vendor !== 'devin') return res;
              const unwrapped =
                res &&
                typeof res === 'object' &&
                'kind' in res &&
                res.kind === 'ok' &&
                'value' in res
                  ? res.value
                  : res;
              if (
                unwrapped &&
                typeof unwrapped === 'object' &&
                'kind' in unwrapped &&
                unwrapped.kind === 'logged_in'
              ) {
                return res;
              }
              const local = probeDevinLocalAuth(probeEnv);
              return local.kind === 'logged_in' ? local : res;
            })
          : vendor === 'devin'
            ? Promise.resolve(probeDevinLocalAuth(probeEnv))
            : instAvailable && vendor === 'opencode'
              ? Promise.resolve(probeOpenCodeLocalAuth(probeEnv, this.now()))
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
      }
    }

    let usage: MachineAccountUsage | undefined;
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
            const durationMs =
              typeof w.durationMs === 'number' && Number.isFinite(w.durationMs) && w.durationMs > 0
                ? Math.round(w.durationMs)
                : undefined;
            const rawScope = w.scope;
            const scope =
              rawScope?.kind === 'account'
                ? ({ kind: 'account' } as const)
                : (rawScope?.kind === 'model' || rawScope?.kind === 'models') &&
                    typeof rawScope.name === 'string' &&
                    rawScope.name.trim() !== ''
                  ? ({ kind: rawScope.kind, name: rawScope.name.trim().slice(0, 64) } as const)
                  : undefined;
            return {
              name: String(id ?? w.name ?? w.label ?? 'window').slice(0, 64),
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
          usage = { windows, updatedAt: nowMs };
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
        ),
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

    this.lastProbedStates.set(`${vendor}:${meta.id}`, state);

    return {
      id: meta.id,
      label: meta.label,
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
    const loginEnv: Record<string, string> =
      vendor === 'claude'
        ? { ...stripClaudeAuthEnv(process.env), ...extraEnv }
        : { ...(process.env as Record<string, string>), ...extraEnv };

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
        const resolvedLabel = label?.trim() || result.account?.email?.trim();
        if (isFresh) {
          this.ensureAccount(vendor, targetAccountId, resolvedLabel);
        } else if (label !== undefined && label.trim() !== '') {
          this.patchAccount(vendor, targetAccountId, { label: label.trim() });
        } else {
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
    if (cur.importedSystemLogin === true || this.disableHostProbes) return { imported: false };
    const runtime = this.runtimes[vendor];
    const probeEnv: Record<string, string> =
      vendor === 'claude'
        ? stripClaudeAuthEnv(process.env)
        : { ...(process.env as Record<string, string>) };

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
            ? probeOpenCodeLocalAuth(probeEnv, this.now())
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
      this.vendors[vendor] = { ...this.vendors[vendor], importedSystemLogin: true };
      this.saveState();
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
