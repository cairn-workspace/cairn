import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, sep } from 'node:path';
import type { AvailableInstallation } from '@cairn/oar-runtime';
import {
  type AccountEnvOptions,
  accountDirFor,
  accountEnvFor,
  accountProbeEnvFor,
  createAntigravityOwnStore,
  type DoubaoUsageDeps,
  defaultRuntimeProbeTimeoutMs,
  ensureDir0700,
  ensureStandardCliPathsInEnv,
  type ObservedAccountQuota,
  type OpencodeAuthProbeResult,
  probeAntigravityLocalPlan,
  probeOpencodeProviderAuth,
  singleFlightRuntimeProbe,
} from '@cairn/oar-runtime';
import {
  ACCOUNT_VENDOR_NAMES,
  type AccountState,
  type AccountSuspension,
  accountVendorSignsInOncePerRunner,
  accountVendorSignsOutOnRemoval,
  everyQuotaGroupHeld,
  type MachineAccountEntry,
  type MachineAccountsCapabilities,
  mergeAccountOrder,
  type OarRuntimeModel,
  type QuotaGroup,
} from '@cairn/shared';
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
import type { ProviderCatalogCache } from './provider-catalog-cache.js';
import {
  adoptVendorAccountAsSystemLogin,
  buildAccountsSnapshot,
  detectVendorHostLogin,
  type HostLoginContext,
  importVendorHostLogin,
  migrateVendorCopiesToSystemLogin,
  probeVendorHostLogin,
  resetVendorHostLoginRetry,
  resolveVendorHostLogin,
} from './runner-accounts/host-login.js';
import {
  type RedeemLimitResetInput,
  redeemRunnerAccountLimitReset,
} from './runner-accounts/limit-reset.js';
import { defaultHostProbeHooks } from './runner-accounts/local-fast-probe.js';
import {
  deduplicateVendorAccountEntries,
  findSignedInTwin,
  type LoginFlowContext,
  startRunnerLogin,
} from './runner-accounts/login.js';
import {
  type AntigravityModelProbeCache,
  clearAntigravityModelProbeCache,
} from './runner-accounts/model-probe-cache.js';
import {
  type AntigravityPlanCacheEntry,
  devinCredentialsPathForEnv,
  holdsDevinCliKey,
  isAvailableInstallationSnapshot,
  type ProbeAccountContext,
  probeRunnerAccount,
  withTimeout,
} from './runner-accounts/probe.js';
import { ProgressiveVendorCache } from './runner-accounts/progressive-cache.js';
import {
  type EventQuotaEnsureRequest,
  type EventQuotaEnsureResult,
  EventQuotaRefresher,
} from './runner-accounts/quota-event-refresh.js';
import type { AccountQuotaRefreshResult } from './runner-accounts/quota-refresh.js';
import { QuotaRefreshCoordinator } from './runner-accounts/quota-refresh-coordinator.js';
import {
  AutoProbeQuotaSyncTracker,
  attachVendorQuotaSync,
  QuotaRateLimitTracker,
  withAutoProbeSyncOptions,
} from './runner-accounts/quota-refresh-policy.js';
import {
  ACCOUNT_ID_PATTERN,
  baseVendorProbeEnv,
  loadPersistedVendors,
  patchedQuotaHolds,
  removeAccountDirInsideStore,
  savePersistedVendors,
} from './runner-accounts/storage.js';
import {
  ACCOUNT_LOGOUT_TIMEOUT_MS,
  type AccountChangeEvent,
  type AccountSnapshotOptions,
  AccountStillSignedInError,
  type ActiveLoginEntry,
  DEFAULT_USAGE_PROBE_TIMEOUT_MS,
  defaultRunnerAccountRuntime,
  isRunnerAccountVendor,
  type ProbedUsageRecord,
  RUNNER_ACCOUNT_VENDORS,
  type RunnerAccountRuntime,
  type RunnerAccountsManagerOptions,
  type RunnerAccountVendor,
  type StartRunnerLoginOptions,
  type StoredAccountMeta,
  type StoredVendorState,
} from './runner-accounts/types.js';
import {
  canonicalUsageFingerprint,
  cloneUsage,
  mergeObservedUsageWindows,
} from './runner-accounts/usage-record.js';

export {
  type AccountChangeEvent,
  type AccountSnapshotOptions,
  AccountStillSignedInError,
  defaultRunnerAccountRuntime,
  isRunnerAccountVendor,
  RUNNER_ACCOUNT_VENDORS,
  type RunnerAccountRuntime,
  type RunnerAccountsManagerOptions,
  type RunnerAccountVendor,
  removeAccountDirInsideStore,
  type StartRunnerLoginOptions,
  type StoredAccountMeta,
  type StoredVendorState,
};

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
  private readonly changeListeners = new Set<(change?: AccountChangeEvent) => void>();
  private readonly observedListeners = new Set<() => void>();
  private readonly hostLogins = new Map<RunnerAccountVendor, { identity?: string }>();
  private readonly hostLoginRetries = new Set<RunnerAccountVendor>();
  private readonly hostLoginRetryAttempts = new Map<RunnerAccountVendor, number>();
  private readonly hostLoginRetryExhausted = new Set<RunnerAccountVendor>();
  private readonly hostLoginRetryTimers = new Map<
    RunnerAccountVendor,
    ReturnType<typeof setTimeout>
  >();
  private readonly hostLoginSeenOut = new Set<RunnerAccountVendor>();
  private readonly hostLoginLogged = new Map<RunnerAccountVendor, string>();
  private readonly activeLogins = new Map<string, ActiveLoginEntry>();
  private readonly pendingSignOuts = new Map<RunnerAccountVendor, Promise<unknown>>();
  private readonly hostMigrated = new Set<RunnerAccountVendor>();
  private readonly progressive = new ProgressiveVendorCache(() =>
    this.notifyChange({ kind: 'progressive' }),
  );
  private readonly lastProbedStates = new Map<string, AccountState>();
  private readonly lastLoggedStates = new Map<string, string>();
  private readonly log: ((line: string) => void) | undefined;
  private readonly lastProbedUsage = new Map<string, ProbedUsageRecord>();
  private readonly lastProbedModels = new Map<string, OarRuntimeModel[]>();
  private readonly rateLimitTracker = new QuotaRateLimitTracker();
  private readonly autoProbeSync = new AutoProbeQuotaSyncTracker();
  private eventQuotaRefresher: EventQuotaRefresher | undefined;
  private quotaCoordinator: QuotaRefreshCoordinator | undefined;
  private readonly accountGenerations = new Map<string, number>();
  private readonly antigravityPlanCache = new Map<string, AntigravityPlanCacheEntry>();
  private readonly antigravityModelProbeCache: AntigravityModelProbeCache = new Map();
  private readonly catalogCache: ProviderCatalogCache | undefined;
  private readonly doubaoUsageDeps: DoubaoUsageDeps | undefined;
  private readonly doubaoWebPollIntervalMs: number | undefined;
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
    this.catalogCache = options.catalogCache;
    this.doubaoUsageDeps = options.doubaoUsageDeps;
    this.doubaoWebPollIntervalMs = options.doubaoWebPollIntervalMs;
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

  private loadState() {
    return loadPersistedVendors(this.statePath);
  }
  private saveState(): void {
    savePersistedVendors(this.statePath, this.vendors);
  }

  watch(listener: (change?: AccountChangeEvent) => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  /**
   * Listen to passive live quota observations. Subscribers should refresh
   * cached presence without marking the account prober dirty.
   */
  watchObserved(listener: () => void): () => void {
    this.observedListeners.add(listener);
    return () => {
      this.observedListeners.delete(listener);
    };
  }

  private notifyChange(change?: AccountChangeEvent): void {
    for (const listener of this.changeListeners) listener(change);
  }

  private notifyObserved(): void {
    for (const listener of this.observedListeners) listener();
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

  ensureAccount(
    vendor: RunnerAccountVendor,
    accountId: string,
    label?: string,
    known?: { readonly identity?: string; readonly plan?: string },
  ): StoredAccountMeta {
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
      ...(known?.identity !== undefined ? { lastIdentity: known.identity } : {}),
      ...(known?.plan !== undefined ? { lastPlan: known.plan } : {}),
    };
    this.vendors[vendor] = {
      ...cur,
      activeAccountId: cur.activeAccountId ?? accountId,
      order: [...cur.order, accountId],
      accounts: { ...cur.accounts, [accountId]: meta },
    };
    this.saveState();
    this.notifyChange({ kind: 'mutation', vendor });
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
    this.notifyChange({ kind: 'mutation', vendor });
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
    this.notifyChange({ kind: 'mutation', vendor });
    if (patch.suspended !== undefined && existing.suspended === undefined) {
      this.log?.(`[accounts] ${vendor} ${accountId} disabled by its provider`);
    }
    return next;
  }

  setOrder(vendor: RunnerAccountVendor, accountIds: readonly string[]): readonly string[] {
    const cur = this.vendors[vendor];
    const nextOrder = mergeAccountOrder(cur.accounts, cur.order, accountIds);
    this.vendors[vendor] = { ...cur, order: nextOrder };
    this.saveState();
    this.notifyChange({ kind: 'mutation', vendor });
    return nextOrder;
  }

  private resetAccountProbeCache(vendor: RunnerAccountVendor, accountId: string): void {
    const accountKey = `${vendor}:${accountId}`;
    this.accountGenerations.set(accountKey, (this.accountGenerations.get(accountKey) ?? 0) + 1);
    this.lastProbedUsage.delete(accountKey);
    this.lastProbedModels.delete(accountKey);
    this.lastProbedStates.delete(accountKey);
    this.rateLimitTracker.clear(accountKey);
    this.autoProbeSync.clear(accountKey);
    resetVendorHostLoginRetry(this.hostLoginContext(), vendor);
    if (vendor === 'antigravity') {
      const prefix = `${accountId}:`;
      for (const key of [...this.antigravityPlanCache.keys()]) {
        if (key.startsWith(prefix)) this.antigravityPlanCache.delete(key);
      }
      clearAntigravityModelProbeCache(this.antigravityModelProbeCache, accountId);
      const meta = this.vendors.antigravity.accounts[accountId];
      if (meta !== undefined && meta.lastPlan !== undefined) {
        const { lastPlan: _stalePlan, ...withoutPlan } = meta;
        this.vendors.antigravity = {
          ...this.vendors.antigravity,
          accounts: { ...this.vendors.antigravity.accounts, [accountId]: withoutPlan },
        };
        this.saveState();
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
    const singleOsUserVendor = accountVendorSignsInOncePerRunner(vendor);
    const hostLogin = meta.system === true || singleOsUserVendor;
    const signsOut =
      !sharedLogin && vendor !== 'antigravity' && (singleOsUserVendor || scope.everywhere === true);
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
    this.notifyChange({ kind: 'mutation', vendor });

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
      this.notifyChange({ kind: 'mutation', vendor });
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
    return vendor !== 'antigravity' && this.vendors[vendor].accounts[accountId]?.system === true
      ? {}
      : {
          ...accountEnvFor(this.home, vendor, accountId, this.accountEnvOptions()),
          ...this.syncedTokenEnv(vendor, accountId),
        };
  }

  private accountProbeEnv(vendor: RunnerAccountVendor, accountId: string): Record<string, string> {
    return vendor !== 'antigravity' && this.vendors[vendor].accounts[accountId]?.system === true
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
    this.notifyChange({ kind: 'mutation', vendor });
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
      ...(vendor === 'doubao'
        ? {
            DOUBAO_WEB_SESSION_FILE: join(
              accountDirFor(this.home, 'doubao', accountId),
              'web-session.json',
            ),
          }
        : {}),
    };
  }

  private probeContext(): ProbeAccountContext {
    return {
      runtimes: this.runtimes,
      disableHostProbes: this.disableHostProbes,
      probeTimeoutMs: this.probeTimeoutMs,
      usageProbeTimeoutMs: this.usageProbeTimeoutMs,
      now: this.now,
      log: this.log,
      probeOpencodeAuth: this.probeOpencodeAuth,
      vendors: this.vendors,
      accountGenerations: this.accountGenerations,
      lastProbedStates: this.lastProbedStates,
      lastLoggedStates: this.lastLoggedStates,
      lastProbedUsage: this.lastProbedUsage,
      lastProbedModels: this.lastProbedModels,
      rateLimitTracker: this.rateLimitTracker,
      antigravityPlanCache: this.antigravityPlanCache,
      antigravityModelProbeCache: this.antigravityModelProbeCache,
      catalogCache: this.catalogCache,
      accountCliEnv: (v, id) => this.accountCliEnv(v, id),
      saveState: () => this.saveState(),
    };
  }
  private loginContext(): LoginFlowContext {
    return {
      home: this.home,
      platform: this.platform,
      probeTimeoutMs: this.probeTimeoutMs,
      runtimes: this.runtimes,
      vendors: this.vendors,
      activeLogins: this.activeLogins,
      pendingSignOuts: this.pendingSignOuts,
      doubaoUsageDeps: this.doubaoUsageDeps,
      doubaoWebPollIntervalMs: this.doubaoWebPollIntervalMs,
      accountEnvOptions: () => this.accountEnvOptions(),
      accountCliEnv: (v, id) => this.accountCliEnv(v, id),
      ensureAccount: (v, id, label, known) => this.ensureAccount(v, id, label, known),
      listVendorAccounts: (v) => this.listVendorAccounts(v),
      deleteAccount: (v, id, opts) => this.deleteAccount(v, id, opts),
      clearSuspension: (v, id) => this.clearSuspension(v, id),
      resetAccountProbeCache: (v, id) => this.resetAccountProbeCache(v, id),
      adoptAccountAsSystemLogin: (v, id) =>
        adoptVendorAccountAsSystemLogin(this.hostLoginContext(), v, id),
      probeAccount: (v, m, i, a) => this.probeAccount(v, m, i, a),
      probeHostLogin: (v, i, a) => probeVendorHostLogin(this.hostLoginContext(), v, i, a),
      importHostLogin: (v) => this.importHostLogin(v),
      cancelLogin: (id) => this.cancelLogin(id),
      saveState: () => this.saveState(),
      notifyChange: () => this.notifyChange(),
      onAccountSignedIn: (vendor, accountId) => {
        if (vendor === 'antigravity') {
          queueMicrotask(() => {
            this.ensureFreshQuota({
              vendor: 'antigravity',
              accountIds: [accountId],
              trigger: 'manual_refresh',
            });
          });
          return;
        }
        if (vendor === 'doubao') {
          queueMicrotask(() => {
            this.lastProbedStates.set(`doubao:${accountId}`, 'signed-in');
            const refresher = this.ensureEventQuota();
            refresher.clearAttemptRecord('doubao', accountId);
            refresher.ensureFresh({
              vendor: 'doubao',
              accountIds: [accountId],
              trigger: 'manual_refresh',
            });
          });
        }
      },
      signedInTwinOf: (v, freshId, result, inst, prefetchedProbe) =>
        findSignedInTwin(this.loginContext(), v, freshId, result, inst, prefetchedProbe),
    };
  }
  private hostLoginContext(): HostLoginContext {
    const ctx: HostLoginContext = {
      home: this.home,
      disableHostProbes: this.disableHostProbes,
      platform: this.platform,
      probeTimeoutMs: this.probeTimeoutMs,
      usageProbeTimeoutMs: this.usageProbeTimeoutMs,
      log: this.log,
      runtimes: this.runtimes,
      probeOpencodeAuth: this.probeOpencodeAuth,
      ...defaultHostProbeHooks(this.runtimes),
      vendors: this.vendors,
      hostLogins: this.hostLogins,
      hostLoginRetries: this.hostLoginRetries,
      hostLoginRetryAttempts: this.hostLoginRetryAttempts,
      hostLoginRetryExhausted: this.hostLoginRetryExhausted,
      hostLoginRetryTimers: this.hostLoginRetryTimers,
      hostLoginSeenOut: this.hostLoginSeenOut,
      hostLoginLogged: this.hostLoginLogged,
      hostMigrated: this.hostMigrated,
      lastProbedStates: this.lastProbedStates,
      lastProbedUsage: this.lastProbedUsage,
      lastProbedModels: this.lastProbedModels,
      catalogCache: this.catalogCache,
      listVendorAccounts: (v) => this.listVendorAccounts(v),
      setActive: (v, id) => this.setActive(v, id),
      resetAccountProbeCache: (v, id) => this.resetAccountProbeCache(v, id),
      probeAccount: (v, m, i, a, o) => this.probeAccount(v, m, i, a, o),
      deduplicateVendorAccounts: (v, e) =>
        deduplicateVendorAccountEntries(this.loginContext(), v, e),
      adoptAccountAsSystemLogin: (v, id) => adoptVendorAccountAsSystemLogin(ctx, v, id),
      migrateCopiesToSystemLogin: (v, i) => migrateVendorCopiesToSystemLogin(ctx, v, i),
      probeHostLogin: (v, i, a) => probeVendorHostLogin(ctx, v, i, a),
      detectHostLogin: (v, i) => detectVendorHostLogin(ctx, v, i),
      hostLoginOf: (v, host) => resolveVendorHostLogin(ctx, v, host),
      saveState: () => this.saveState(),
      notifyChange: (change) => this.notifyChange(change),
      onVendorSnapshot: (v, d) => this.progressive.record(v, d),
      cachedVendorSnapshot: (v) => this.progressive.snapshot()[v],
    };
    return ctx;
  }
  async probeAccount(
    vendor: RunnerAccountVendor,
    meta: StoredAccountMeta,
    installation?: unknown,
    prefetchedAuth?: unknown,
    options?: AccountSnapshotOptions,
  ): Promise<MachineAccountEntry> {
    return probeRunnerAccount(
      this.probeContext(),
      vendor,
      meta,
      installation,
      prefetchedAuth,
      withAutoProbeSyncOptions(vendor, meta.id, this.autoProbeSync, this.now, options),
    );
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
    resetVendorHostLoginRetry(this.hostLoginContext(), opts.vendor);
    return startRunnerLogin(this.loginContext(), opts);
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

  async importHostLogin(vendor: RunnerAccountVendor): Promise<string | null> {
    resetVendorHostLoginRetry(this.hostLoginContext(), vendor);
    return importVendorHostLogin(this.hostLoginContext(), vendor);
  }
  redeemLimitReset(
    vendor: RunnerAccountVendor,
    accountId: string,
    input: RedeemLimitResetInput,
  ): Promise<void> {
    return redeemRunnerAccountLimitReset(
      {
        owner: this,
        accountExists: this.vendors[vendor].accounts[accountId] !== undefined,
        runtime: this.runtimes[vendor],
        env: accountProbeEnvFor(this.home, vendor, accountId, this.accountEnvOptions()),
        timeoutMs: this.usageProbeTimeoutMs,
      },
      vendor,
      accountId,
      input,
    );
  }
  observeUsage(
    vendor: RunnerAccountVendor,
    accountId: string | null | undefined,
    observed: ObservedAccountQuota,
  ): boolean {
    const resolvedId = accountId ?? this.vendors[vendor].activeAccountId;
    if (!resolvedId) return false;
    const meta = this.vendors[vendor].accounts[resolvedId];
    if (meta === undefined) return false;

    const accountKey = `${vendor}:${resolvedId}`;
    const nowMs = this.now();
    const updatedAt = Number.isFinite(nowMs) ? Math.max(0, Math.trunc(nowMs)) : 0;
    const prevRecord = this.lastProbedUsage.get(accountKey);
    const prevState = this.lastProbedStates.get(accountKey);
    const mergedWindows =
      observed.windows.length > 0
        ? mergeObservedUsageWindows(prevRecord?.usage.windows, observed.windows)
        : (prevRecord?.usage.windows ?? []);

    let nextState = prevState;
    if (observed.rateLimited === true && (prevState === undefined || prevState === 'signed-in')) {
      nextState = 'limited';
    } else if (
      observed.rateLimited === false &&
      prevState === 'limited' &&
      !everyQuotaGroupHeld(meta, nowMs)
    ) {
      const stillExhausted = mergedWindows.some((w) => {
        if (w.scope?.kind !== 'account' || w.usedPercent < 100) return false;
        if (w.resetsAt === undefined) return true;
        const resetMs = Date.parse(w.resetsAt);
        return !Number.isFinite(resetMs) || resetMs <= 0 || resetMs > nowMs;
      });
      if (!stillExhausted) nextState = 'signed-in';
    }

    const plan = observed.plan ?? meta.lastPlan;
    const identity = meta.lastIdentity;
    const effectiveState: AccountState =
      nextState ?? (identity !== undefined ? 'signed-in' : 'unknown');
    const fingerprint = canonicalUsageFingerprint({
      windows: mergedWindows,
      state: effectiveState,
      plan,
      identity,
    });
    const isAntigravityExhaustion =
      vendor === 'antigravity' &&
      (observed.rateLimited === true || observed.windows.some((w) => w.usedPercent >= 100));
    if (
      prevRecord !== undefined &&
      prevRecord.fingerprint === fingerprint &&
      nextState === prevState
    ) {
      const mergedObservedWindows =
        observed.windows.length > 0
          ? mergeObservedUsageWindows(prevRecord.observedWindows, observed.windows)
          : prevRecord.observedWindows;
      this.lastProbedUsage.set(accountKey, {
        ...prevRecord,
        lastObservedAt: updatedAt,
        ...(mergedObservedWindows !== undefined ? { observedWindows: mergedObservedWindows } : {}),
      });
      if (isAntigravityExhaustion) {
        this.ensureEventQuota().scheduleExhaustedRefresh('antigravity', resolvedId);
      }
      return false;
    }

    const nextUsage = { windows: mergedWindows, updatedAt };
    const nextObservedWindows =
      observed.windows.length > 0
        ? mergeObservedUsageWindows(prevRecord?.observedWindows, observed.windows)
        : prevRecord?.observedWindows;
    this.lastProbedUsage.set(accountKey, {
      fingerprint,
      usage: cloneUsage(nextUsage),
      ...(prevRecord?.lastActiveProbeAt !== undefined
        ? { lastActiveProbeAt: prevRecord.lastActiveProbeAt }
        : {}),
      lastObservedAt: updatedAt,
      ...(nextObservedWindows !== undefined ? { observedWindows: nextObservedWindows } : {}),
    });
    if (nextState !== undefined) {
      this.lastProbedStates.set(accountKey, nextState);
    }
    this.progressive.patchAccount(vendor, resolvedId, (entry) => ({
      ...entry,
      ...(nextState !== undefined ? { state: nextState } : {}),
      ...(observed.plan !== undefined ? { plan: observed.plan } : {}),
      ...(mergedWindows.length > 0 ? { usage: cloneUsage(nextUsage) } : {}),
    }));
    this.notifyObserved();
    if (isAntigravityExhaustion) {
      this.ensureEventQuota().scheduleExhaustedRefresh('antigravity', resolvedId);
    }
    return true;
  }

  private ensureEventQuota(): EventQuotaRefresher {
    if (this.eventQuotaRefresher === undefined) {
      this.eventQuotaRefresher = new EventQuotaRefresher({
        now: this.now,
        log: this.log,
        probeTimeoutMs: this.probeTimeoutMs,
        usageProbeTimeoutMs: this.usageProbeTimeoutMs,
        runtimes: this.runtimes,
        vendors: () => this.vendors,
        lastProbedStates: this.lastProbedStates,
        lastProbedUsage: this.lastProbedUsage,
        rateLimitTracker: this.rateLimitTracker,
        progressive: this.progressive,
        accountCliEnv: (v, id) => this.accountCliEnv(v, id),
        cachedAccountState: (v, id) => {
          const lastState = this.lastProbedStates.get(`${v}:${id}`);
          if (lastState !== undefined) return lastState;
          const entry = this.progressive.snapshot()[v]?.accounts.find((e) => e.id === id);
          if (entry !== undefined && entry.state !== 'unknown') return entry.state;
          if (
            this.vendors[v]?.accounts[id]?.lastIdentity !== undefined ||
            entry?.identity !== undefined
          ) {
            return 'signed-in';
          }
          return entry?.state;
        },
        notifyObserved: () => this.notifyObserved(),
        doubaoUsageDeps: this.doubaoUsageDeps,
        resolveFreshPlan: (accountId, usagePlan) =>
          this.resolveEventQuotaFreshPlan(accountId, usagePlan),
        confirmPlan: (vendor, accountId, plan) =>
          this.confirmEventQuotaPlan(vendor, accountId, plan),
      });
    }
    return this.eventQuotaRefresher;
  }

  private async resolveEventQuotaFreshPlan(
    accountId: string,
    usagePlan: string | undefined,
  ): Promise<string | undefined> {
    const now = this.now();
    for (const [key, cached] of this.antigravityPlanCache) {
      if (key.startsWith(`${accountId}:`) && cached.expiresAt > now) return cached.plan;
    }
    const runtime = this.runtimes.antigravity;
    if (runtime !== undefined && typeof runtime.installation === 'function') {
      const installationFn = runtime.installation;
      const inst = await singleFlightRuntimeProbe(
        runtime,
        'installation',
        () => installationFn.call(runtime, { timeoutMs: this.probeTimeoutMs }),
        { maxInFlightMs: this.probeTimeoutMs },
      ).catch(() => null);
      const command =
        inst !== null && typeof (inst as { command?: unknown }).command === 'string'
          ? (inst as { command: string }).command
          : undefined;
      if (command !== undefined) {
        const probed = await probeAntigravityLocalPlan(
          command,
          this.accountCliEnv('antigravity', accountId),
          { timeoutMs: 12_000 },
        );
        if (probed !== undefined) {
          const identity = this.vendors.antigravity?.accounts[accountId]?.lastIdentity ?? '';
          this.antigravityPlanCache.set(`${accountId}:${identity}`, {
            plan: probed,
            expiresAt: now + 5 * 60_000,
          });
          return probed;
        }
      }
    }
    return usagePlan;
  }

  private confirmEventQuotaPlan(
    vendor: RunnerAccountVendor,
    accountId: string,
    plan: string,
  ): void {
    const meta = this.vendors[vendor]?.accounts[accountId];
    if (meta === undefined || meta.lastPlan === plan) return;
    this.vendors[vendor] = {
      ...this.vendors[vendor],
      accounts: { ...this.vendors[vendor].accounts, [accountId]: { ...meta, lastPlan: plan } },
    };
    this.saveState();
  }

  ensureFreshQuota(request: EventQuotaEnsureRequest): EventQuotaEnsureResult {
    const refresher = this.ensureEventQuota();
    if (request.vendor !== undefined) return refresher.ensureFresh(request);
    const antigravity = refresher.ensureFresh({ ...request, vendor: 'antigravity' });
    const doubao = refresher.ensureFresh({ ...request, vendor: 'doubao' });
    return {
      scheduled: [...antigravity.scheduled, ...doubao.scheduled],
      deferred: [...antigravity.deferred, ...doubao.deferred],
      skipped: { ...antigravity.skipped, ...doubao.skipped },
    };
  }

  notifyAntigravityTurnQuotaLimit(accountId: string | null | undefined): void {
    this.ensureEventQuota().scheduleExhaustedRefresh('antigravity', accountId);
  }

  private withActiveAccounts(snapshot: MachineAccountsCapabilities): MachineAccountsCapabilities {
    const refresher = this.ensureEventQuota();
    return Object.fromEntries(
      Object.entries(snapshot).map(([vendor, slot]) => [
        vendor,
        {
          ...slot,
          activeAccountId: this.vendors[vendor as RunnerAccountVendor].activeAccountId,
          accounts: attachVendorQuotaSync(
            vendor as RunnerAccountVendor,
            slot.accounts,
            (v, id) => refresher.getQuotaSync(v, id),
            this.autoProbeSync,
            this.rateLimitTracker,
            this.now(),
          ),
        },
      ]),
    ) as MachineAccountsCapabilities;
  }

  cachedSnapshot = (): MachineAccountsCapabilities =>
    this.withActiveAccounts(this.progressive.snapshot());

  refreshAccountQuota(
    vendor: RunnerAccountVendor,
    accountId: string,
  ): Promise<AccountQuotaRefreshResult> {
    this.quotaCoordinator ??= new QuotaRefreshCoordinator({
      owner: this,
      getAccount: (v, id) => this.vendors[v].accounts[id],
      probeAccount: (v, m, i, a, o) => this.probeAccount(v, m, i, a, o),
      patchAccount: (v, id, updater) => {
        const cur = this.progressive.snapshot()[v]?.accounts.find((a) => a.id === id);
        this.progressive.upsertAccount(
          v,
          updater(cur as never),
          this.vendors[v].activeAccountId,
          typeof this.runtimes[v].login === 'function',
        );
      },
      notifyObserved: () => this.notifyObserved(),
    });
    return this.quotaCoordinator.refreshAccountQuota(vendor, accountId);
  }

  async snapshot(options?: AccountSnapshotOptions): Promise<MachineAccountsCapabilities> {
    return this.withActiveAccounts(
      await this.progressive.run(() => buildAccountsSnapshot(this.hostLoginContext(), options)),
    );
  }
}
