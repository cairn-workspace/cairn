import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AccountEnvOptions, AvailableInstallation } from '@cairn/oar-runtime';
import {
  accountDirFor,
  antigravityOwnStoreDir,
  createAntigravityOwnStore,
  ensureDir0700,
  ensureStandardCliPathsInEnv,
  type OpencodeAuthProbeResult,
  probeAntigravityLocalEmail,
  probeCodexLocalAuth,
  probeSafeEnv,
  readAntigravityHostTokenPayload,
  singleFlightRuntimeProbe,
} from '@cairn/oar-runtime';
import {
  ACCOUNT_VENDOR_NAMES,
  type AccountState,
  accountVendorSignsInOncePerRunner,
  isRunnerOnlyAccountVendor,
  type MachineAccountEntry,
  type MachineAccountsCapabilities,
  type MachineVendorAccounts,
  type OarRuntimeModel,
  storesQuotaHoldsForVendor,
} from '@cairn/shared';
import type { ProviderCatalogCache } from '../provider-catalog-cache.js';
import {
  type CodebuddyAccountProbeResult,
  createHostDiscoveryCacheWriter,
  deferSlowVendorProbe,
  emitPostImportVendorSnapshot,
  hasFreshWarmHostLoginCache,
  hydrateFastHostLogins,
  resolveHydratedCatalogInstallations,
} from './local-fast-probe.js';
import { copyOpencodeHostAuthToAccount } from './opencode-host-import.js';
import { isAvailableInstallationSnapshot, probeDevinLocalAuth, withTimeout } from './probe.js';
import { logHostLogin } from './probe-log.js';
import {
  accountDisplayName,
  accountIdIdentityOf,
  baseVendorProbeEnv,
  isHostLogin,
  removeAccountDirInsideStore,
} from './storage.js';
import {
  type AccountChangeEvent,
  type AccountSnapshotOptions,
  HOST_LOGIN_RETRY_DELAYS_MS,
  type HostLoginProbeResult,
  type ProbedUsageRecord,
  RUNNER_ACCOUNT_VENDORS,
  type RunnerAccountRuntime,
  type RunnerAccountVendor,
  type StoredAccountMeta,
  type StoredVendorState,
} from './types.js';
import { cloneUsage } from './usage-record.js';

const HOST_INSTALL_DISCOVERY_TIMEOUT_MS = 4_000;
const HOST_LOGIN_DISCOVERY_TIMEOUT_MS = 5_000;

export interface HostLoginContext {
  readonly home: string;
  readonly disableHostProbes: boolean;
  readonly platform: NodeJS.Platform;
  readonly probeTimeoutMs: number;
  readonly usageProbeTimeoutMs: number;
  readonly log: ((line: string) => void) | undefined;
  readonly runtimes: Record<RunnerAccountVendor, RunnerAccountRuntime>;
  readonly accountEnvOptions?: () => AccountEnvOptions | undefined;
  readonly installedCommand?: (vendor: RunnerAccountVendor) => Promise<string | null>;
  readonly probeOpencodeAuth: (
    installation: AvailableInstallation,
    env: Record<string, string>,
  ) => Promise<OpencodeAuthProbeResult>;
  readonly probeCodebuddyAccount?: (
    command: string,
    env: Record<string, string>,
    timeoutMs: number,
  ) => Promise<CodebuddyAccountProbeResult>;
  readonly hostDiscoveryCachePath?: string;
  readonly deferSlowDoubao?: boolean;
  readonly vendors: Record<RunnerAccountVendor, StoredVendorState>;
  readonly hostLogins: Map<RunnerAccountVendor, { identity?: string }>;
  readonly hostLoginRetries: Set<RunnerAccountVendor>;
  readonly hostLoginRetryAttempts: Map<RunnerAccountVendor, number>;
  readonly hostLoginRetryExhausted: Set<RunnerAccountVendor>;
  readonly hostLoginRetryTimers: Map<RunnerAccountVendor, ReturnType<typeof setTimeout>>;
  readonly hostLoginSeenOut: Set<RunnerAccountVendor>;
  readonly hostLoginLogged: Map<RunnerAccountVendor, string>;
  readonly hostMigrated: Set<RunnerAccountVendor>;
  readonly lastProbedStates?: ReadonlyMap<string, AccountState>;
  readonly lastProbedUsage?: ReadonlyMap<string, ProbedUsageRecord>;
  readonly lastProbedModels?: ReadonlyMap<string, OarRuntimeModel[]>;
  readonly catalogCache?: ProviderCatalogCache;
  listVendorAccounts(vendor: RunnerAccountVendor): StoredAccountMeta[];
  setActive(vendor: RunnerAccountVendor, accountId: string): boolean;
  resetAccountProbeCache(vendor: RunnerAccountVendor, accountId: string): void;
  probeAccount(
    vendor: RunnerAccountVendor,
    meta: StoredAccountMeta,
    installation?: unknown,
    prefetchedAuth?: unknown,
    options?: AccountSnapshotOptions,
  ): Promise<MachineAccountEntry>;
  deduplicateVendorAccounts(
    vendor: RunnerAccountVendor,
    entries: readonly MachineAccountEntry[],
  ): readonly MachineAccountEntry[];
  adoptAccountAsSystemLogin(vendor: RunnerAccountVendor, accountId: string): void;
  migrateCopiesToSystemLogin(vendor: RunnerAccountVendor, installation: unknown): Promise<void>;
  probeHostLogin(
    vendor: RunnerAccountVendor,
    installation?: unknown,
    account?: { env: Record<string, string>; scopeKey: string },
  ): Promise<HostLoginProbeResult>;
  detectHostLogin(
    vendor: RunnerAccountVendor,
    installation?: unknown,
  ): Promise<{ identity?: string } | null>;
  hostLoginOf(
    vendor: RunnerAccountVendor,
    host: { loggedIn: boolean; signedOut?: boolean; reason?: string; identity?: string },
  ): { identity?: string } | null;
  saveState(): void;
  notifyChange(change?: AccountChangeEvent): void;
  onVendorSnapshot?(vendor: RunnerAccountVendor, data: MachineVendorAccounts): void;
  cachedVendorSnapshot?(vendor: RunnerAccountVendor): MachineVendorAccounts | undefined;
}

export function resetVendorHostLoginRetry(
  ctx: Pick<
    HostLoginContext,
    | 'hostLoginRetries'
    | 'hostLoginRetryAttempts'
    | 'hostLoginRetryExhausted'
    | 'hostLoginRetryTimers'
  >,
  vendor: RunnerAccountVendor,
): void {
  const timer = ctx.hostLoginRetryTimers.get(vendor);
  if (timer !== undefined) {
    clearTimeout(timer);
    ctx.hostLoginRetryTimers.delete(vendor);
  }
  ctx.hostLoginRetries.delete(vendor);
  ctx.hostLoginRetryAttempts.delete(vendor);
  ctx.hostLoginRetryExhausted.delete(vendor);
}

export function adoptVendorAccountAsSystemLogin(
  ctx: HostLoginContext,
  vendor: RunnerAccountVendor,
  accountId: string,
): void {
  if (!accountVendorSignsInOncePerRunner(vendor)) return;
  const cur = ctx.vendors[vendor];
  const meta = cur.accounts[accountId];
  if (meta === undefined) return;
  ctx.vendors[vendor] = {
    ...cur,
    accounts: { ...cur.accounts, [accountId]: { ...meta, system: true } },
  };
  removeAccountDirInsideStore(ctx.home, vendor, accountId);
  ctx.resetAccountProbeCache(vendor, accountId);
  ctx.saveState();
  ctx.notifyChange({ kind: 'mutation', vendor });
}

export async function migrateVendorCopiesToSystemLogin(
  ctx: HostLoginContext,
  vendor: RunnerAccountVendor,
  _installation: unknown,
): Promise<void> {
  if (ctx.hostMigrated.has(vendor)) return;
  ctx.hostMigrated.add(vendor);
  if (!accountVendorSignsInOncePerRunner(vendor)) return;
  const accounts = ctx.listVendorAccounts(vendor);
  for (const meta of accounts) {
    if (meta.system === true) removeAccountDirInsideStore(ctx.home, vendor, meta.id);
  }
}

export async function probeVendorHostLogin(
  ctx: HostLoginContext,
  vendor: RunnerAccountVendor,
  installation?: unknown,
  account?: { env: Record<string, string>; scopeKey: string },
): Promise<{
  loggedIn: boolean;
  signedOut?: boolean;
  reason?: string;
  detail?: string;
  identity?: string;
  plan?: string;
  authRaw?: unknown;
}> {
  if (ctx.disableHostProbes) return { loggedIn: false };
  ensureStandardCliPathsInEnv(process.env, { platform: ctx.platform });
  const runtime = ctx.runtimes[vendor];
  const probeEnv: Record<string, string> = probeSafeEnv(
    vendor,
    account?.env ?? baseVendorProbeEnv(vendor, process.env, ctx.platform),
    ctx.platform,
  );

  const installFn = runtime.installation;
  let inst = installation;
  if (inst === undefined && typeof installFn === 'function') {
    inst = await withTimeout(
      singleFlightRuntimeProbe(runtime, 'installation', () =>
        installFn.call(runtime, { timeoutMs: ctx.probeTimeoutMs }),
      ),
      ctx.probeTimeoutMs,
      null,
    );
  }
  const availableInst = isAvailableInstallationSnapshot(inst) ? inst : null;
  const authStatusFn = runtime.authStatus;
  const hasAuthProbe =
    typeof authStatusFn === 'function' ||
    vendor === 'devin' ||
    vendor === 'opencode' ||
    (vendor === 'codebuddy' && typeof ctx.probeCodebuddyAccount === 'function');

  const authBudgetMs =
    account !== undefined && typeof runtime.accountUsage === 'function'
      ? ctx.usageProbeTimeoutMs
      : account !== undefined || ctx.platform === 'win32'
        ? ctx.probeTimeoutMs
        : Math.min(ctx.probeTimeoutMs, HOST_LOGIN_DISCOVERY_TIMEOUT_MS);
  const authRaw: unknown =
    availableInst !== null &&
    vendor === 'codebuddy' &&
    availableInst.via === 'executable' &&
    typeof availableInst.command === 'string' &&
    typeof ctx.probeCodebuddyAccount === 'function'
      ? await withTimeout(
          ctx.probeCodebuddyAccount(availableInst.command, probeEnv, authBudgetMs).then((result) =>
            result.kind === 'logged_in'
              ? {
                  kind: 'logged_in',
                  account: {
                    ...(result.account.nickname ? { displayName: result.account.nickname } : {}),
                  },
                }
              : result.kind === 'logged_out'
                ? { kind: 'logged_out' }
                : { kind: 'unknown', detail: result.reason },
          ),
          authBudgetMs,
          null,
        )
      : availableInst !== null && typeof authStatusFn === 'function'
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
                ctx.probeOpencodeAuth(availableInst, probeEnv),
                ctx.probeTimeoutMs,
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
    const installKind =
      typeof inst === 'object' && inst !== null ? (inst as { kind?: unknown }).kind : undefined;
    const installCode =
      typeof inst === 'object' && inst !== null ? (inst as { code?: unknown }).code : undefined;
    const installTerminal =
      installKind === 'not_found' ||
      (installKind === 'unsupported' && installCode !== 'readiness_failed') ||
      installKind === 'unavailable' ||
      installCode === 'dependency_missing' ||
      installCode === 'unsupported' ||
      installCode === 'not_found';
    const authUnsupported = availableInst !== null && !hasAuthProbe;
    const signedOut =
      (typeof auth === 'object' &&
        auth !== null &&
        (auth as { kind?: unknown }).kind === 'logged_out') ||
      ((installTerminal || authUnsupported) && (auth === null || auth === undefined));
    const reason =
      availableInst === null
        ? `installation ${inst === null || inst === undefined ? 'timed out' : String(installCode ?? installKind)}`
        : authUnsupported
          ? 'auth status unsupported'
          : auth === null || auth === undefined
            ? 'auth status timed out'
            : `auth status ${String((auth as { kind?: unknown }).kind)}`;
    const detail =
      typeof auth === 'object' &&
      auth !== null &&
      'detail' in auth &&
      typeof (auth as { detail?: unknown }).detail === 'string' &&
      (auth as { detail: string }).detail.trim() !== ''
        ? (auth as { detail: string }).detail.trim()
        : undefined;
    return {
      loggedIn: false,
      signedOut,
      reason,
      ...(detail !== undefined ? { detail } : {}),
    };
  }

  const authAccount = (
    auth as {
      account?: { email?: string; displayName?: string; accountId?: string; plan?: string };
    }
  ).account;
  let identity = authAccount?.email?.trim() || accountDisplayName(authAccount) || undefined;
  let localPlan: string | undefined;
  if (identity === undefined && vendor === 'codex') {
    ({ email: identity, plan: localPlan } = probeCodexLocalAuth(probeEnv, ctx.platform));
  }
  if (identity === undefined && vendor === 'antigravity') {
    identity = probeAntigravityLocalEmail(probeEnv);
  }
  const accountUsageFn = runtime.accountUsage;
  if (identity === undefined && availableInst !== null && typeof accountUsageFn === 'function') {
    const usageRaw = await withTimeout(
      accountUsageFn.call(runtime, availableInst, { env: probeEnv }),
      ctx.probeTimeoutMs,
      null,
    );
    if (usageRaw && typeof usageRaw === 'object' && 'email' in usageRaw) {
      const email = (usageRaw as { email?: unknown }).email;
      if (typeof email === 'string' && email.trim() !== '') {
        identity = email.trim().slice(0, 200);
      }
    }
  }
  const plan = authAccount?.plan?.trim() ?? localPlan;
  return {
    loggedIn: true,
    identity: identity ?? accountIdIdentityOf(authAccount),
    ...(plan ? { plan } : {}),
    authRaw,
  };
}

export async function detectVendorHostLogin(
  ctx: HostLoginContext,
  vendor: RunnerAccountVendor,
  installation?: unknown,
): Promise<{ identity?: string } | null> {
  if (ctx.disableHostProbes || !accountVendorSignsInOncePerRunner(vendor)) return null;
  const accounts = ctx.listVendorAccounts(vendor);
  const hostLoginHeld =
    accounts.some((meta) => meta.system === true) ||
    (accountVendorSignsInOncePerRunner(vendor) && accounts.length > 0);
  if (hostLoginHeld) {
    ctx.hostLoginSeenOut.delete(vendor);
    return null;
  }
  const host = ctx.hostLoginOf(vendor, await ctx.probeHostLogin(vendor, installation));
  if (host === null) return null;
  return accounts.some((meta) => isHostLogin(vendor, host.identity, meta)) ? null : host;
}

export function resolveVendorHostLogin(
  ctx: HostLoginContext,
  vendor: RunnerAccountVendor,
  host: { loggedIn: boolean; signedOut?: boolean; reason?: string; identity?: string },
): { identity?: string } | null {
  if (host.loggedIn) {
    const found = host.identity !== undefined ? { identity: host.identity } : {};
    logHostLogin(ctx, vendor, 'found');
    ctx.hostLogins.set(vendor, found);
    resetVendorHostLoginRetry(ctx, vendor);
    ctx.hostLoginSeenOut.delete(vendor);
    return found;
  }
  if (host.signedOut === true) {
    ctx.hostLogins.delete(vendor);
    logHostLogin(ctx, vendor, `none (${host.reason ?? 'signed out'})`);
    ctx.hostLoginSeenOut.add(vendor);
    resetVendorHostLoginRetry(ctx, vendor);
    return null;
  }
  ctx.hostLoginSeenOut.delete(vendor);
  const known = ctx.hostLogins.get(vendor);
  if (known === undefined && !ctx.hostLoginRetries.has(vendor)) {
    const attempt = ctx.hostLoginRetryAttempts.get(vendor) ?? 0;
    const delayMs = HOST_LOGIN_RETRY_DELAYS_MS[attempt];
    if (delayMs === undefined) {
      if (!ctx.hostLoginRetryExhausted.has(vendor)) {
        ctx.hostLoginRetryExhausted.add(vendor);
        ctx.log?.(
          `[accounts] ${vendor} host login unclear (${host.reason ?? 'no answer'}); retry paused after ${HOST_LOGIN_RETRY_DELAYS_MS.length} attempts`,
        );
      }
      return null;
    }
    ctx.hostLoginRetryAttempts.set(vendor, attempt + 1);
    ctx.log?.(
      `[accounts] ${vendor} host login unclear (${host.reason ?? 'no answer'}); asking again in ${delayMs / 1000}s (attempt ${attempt + 1}/${HOST_LOGIN_RETRY_DELAYS_MS.length})`,
    );
    ctx.hostLoginRetries.add(vendor);
    const timer = setTimeout(() => {
      ctx.hostLoginRetryTimers.delete(vendor);
      ctx.hostLoginRetries.delete(vendor);
      ctx.notifyChange({ kind: 'retry', vendor });
    }, delayMs);
    timer.unref?.();
    ctx.hostLoginRetryTimers.set(vendor, timer);
  }
  return known ?? null;
}

export async function importVendorHostLogin(
  ctx: HostLoginContext,
  vendor: RunnerAccountVendor,
): Promise<string | null> {
  if (ctx.disableHostProbes) return null;
  if (!accountVendorSignsInOncePerRunner(vendor)) {
    const agyPayload =
      vendor === 'antigravity'
        ? readAntigravityHostTokenPayload(
            baseVendorProbeEnv('antigravity', process.env, ctx.platform),
            {
              platform: ctx.platform,
              allowDefaultKeychain: true,
            },
          )
        : null;
    const host =
      agyPayload !== null
        ? agyPayload.email !== undefined
          ? { identity: agyPayload.email }
          : {}
        : ctx.hostLoginOf(vendor, await ctx.probeHostLogin(vendor));
    if (host === null) return null;
    const cur = ctx.vendors[vendor];
    const existing = cur.order
      .map((id) => cur.accounts[id])
      .find(
        (meta) =>
          meta !== undefined && meta.system !== true && isHostLogin(vendor, host.identity, meta),
      );
    const accountId = existing?.id ?? `acct_${randomBytes(6).toString('hex')}`;
    ensureDir0700(accountDirFor(ctx.home, vendor, accountId));
    if (vendor === 'antigravity') {
      createAntigravityOwnStore(ctx.home, accountId);
      if (agyPayload !== null) {
        const cliDir = join(
          antigravityOwnStoreDir(accountDirFor(ctx.home, 'antigravity', accountId)),
          'antigravity-cli',
        );
        mkdirSync(cliDir, { recursive: true, mode: 0o700 });
        writeFileSync(join(cliDir, 'antigravity-oauth-token'), agyPayload.raw, {
          encoding: 'utf8',
          mode: 0o600,
        });
      }
    } else if (vendor === 'opencode') {
      await copyOpencodeHostAuthToAccount({
        home: ctx.home,
        accountId,
        platform: ctx.platform,
        ...(ctx.accountEnvOptions !== undefined
          ? { accountEnvOptions: ctx.accountEnvOptions() }
          : {}),
        ...(ctx.installedCommand !== undefined ? { installedCommand: ctx.installedCommand } : {}),
      });
    }
    if (existing === undefined) {
      const meta: StoredAccountMeta = {
        id: accountId,
        label: host.identity ?? ACCOUNT_VENDOR_NAMES[vendor],
        paused: false,
        ...(host.identity !== undefined ? { lastIdentity: host.identity } : {}),
      };
      ctx.vendors[vendor] = {
        activeAccountId: cur.activeAccountId ?? accountId,
        order: [...cur.order, accountId],
        accounts: { ...cur.accounts, [accountId]: meta },
      };
    }
    ctx.hostLogins.delete(vendor);
    ctx.resetAccountProbeCache(vendor, accountId);
    ctx.saveState();
    emitPostImportVendorSnapshot(ctx, vendor, accountId);
    ctx.notifyChange({ kind: 'mutation', vendor });
    return accountId;
  }
  const host = ctx.hostLoginOf(vendor, await ctx.probeHostLogin(vendor));
  if (host === null) return null;
  const cur = ctx.vendors[vendor];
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
    ctx.hostLogins.delete(vendor);
    if (holder.system !== true) ctx.adoptAccountAsSystemLogin(vendor, holder.id);
    emitPostImportVendorSnapshot(ctx, vendor, holder.id);
    return holder.id;
  }
  const accountId = `acct_${randomBytes(6).toString('hex')}`;
  const meta: StoredAccountMeta = {
    id: accountId,
    label: host.identity ?? ACCOUNT_VENDOR_NAMES[vendor],
    paused: false,
    system: true,
  };
  ctx.vendors[vendor] = {
    activeAccountId: cur.activeAccountId ?? accountId,
    order: [...cur.order, accountId],
    accounts: { ...cur.accounts, [accountId]: meta },
  };
  ctx.hostLogins.delete(vendor);
  ctx.resetAccountProbeCache(vendor, accountId);
  ctx.saveState();
  emitPostImportVendorSnapshot(ctx, vendor, accountId);
  ctx.notifyChange({ kind: 'mutation', vendor });
  return accountId;
}

function seedPersistedVendorSnapshots(
  ctx: HostLoginContext,
  targetVendors?: ReadonlySet<RunnerAccountVendor> | null,
): void {
  if (ctx.onVendorSnapshot === undefined) return;
  for (const vendor of RUNNER_ACCOUNT_VENDORS) {
    if (targetVendors != null && !targetVendors.has(vendor)) continue;
    const cur = ctx.vendors[vendor];
    if (cur.order.length === 0) continue;
    const entries: MachineAccountEntry[] = cur.order
      .map((id) => cur.accounts[id])
      .filter((meta): meta is StoredAccountMeta => meta !== undefined)
      .map((meta) => {
        const accountKey = `${vendor}:${meta.id}`;
        const identity = meta.lastIdentity;
        const state: AccountState =
          meta.suspended !== undefined
            ? 'suspended'
            : (ctx.lastProbedStates?.get(accountKey) ??
              (meta.lastIdentity !== undefined ? 'signed-in' : 'unknown'));
        const cachedUsage = ctx.lastProbedUsage?.get(accountKey)?.usage;
        const cachedModels = ctx.lastProbedModels?.get(accountKey);
        return {
          id: meta.id,
          label: meta.label,
          ...(identity !== undefined ? { identity } : {}),
          state,
          ...(meta.suspended?.appealUrl !== undefined
            ? { appealUrl: meta.suspended.appealUrl }
            : {}),
          ...(meta.system === true || accountVendorSignsInOncePerRunner(vendor)
            ? { hostLogin: true as const }
            : {}),
          ...(meta.lastPlan !== undefined ? { plan: meta.lastPlan } : {}),
          ...(cachedUsage !== undefined ? { usage: cloneUsage(cachedUsage) } : {}),
          ...((state === 'signed-in' || state === 'limited') &&
          cachedModels !== undefined &&
          cachedModels.length > 0
            ? { models: cachedModels }
            : {}),
          paused: meta.paused,
          ...(storesQuotaHoldsForVendor(vendor)
            ? {
                ...(meta.limitedUntil !== undefined ? { limitedUntil: meta.limitedUntil } : {}),
                ...(meta.cooldownUntil !== undefined ? { cooldownUntil: meta.cooldownUntil } : {}),
                ...(meta.heldAt !== undefined ? { heldAt: meta.heldAt } : {}),
                ...(meta.groupHolds !== undefined ? { groupHolds: meta.groupHolds } : {}),
              }
            : {}),
        };
      });
    if (entries.length === 0) continue;
    ctx.onVendorSnapshot(vendor, {
      activeAccountId: cur.activeAccountId,
      accounts: entries,
      canSignIn: typeof ctx.runtimes[vendor].login === 'function',
    });
  }
}

export async function buildAccountsSnapshot(
  ctx: HostLoginContext,
  options?: AccountSnapshotOptions,
): Promise<MachineAccountsCapabilities> {
  if (!ctx.disableHostProbes) {
    ensureStandardCliPathsInEnv(process.env, { platform: ctx.platform });
  }
  const cache = createHostDiscoveryCacheWriter({
    cachePath: ctx.hostDiscoveryCachePath ?? join(ctx.home, 'host-discovery-cache.json'),
    disableHostProbes: ctx.disableHostProbes,
    platform: ctx.platform,
  });

  const forceRefresh = options?.forceRefresh === true;
  const targetVendors =
    options?.vendors !== undefined && options.vendors.length > 0
      ? new Set<RunnerAccountVendor>(options.vendors)
      : null;
  seedPersistedVendorSnapshots(ctx, targetVendors);
  const hydratedCatalog =
    !ctx.disableHostProbes && !forceRefresh
      ? resolveHydratedCatalogInstallations(ctx.catalogCache)
      : new Map();
  const fallbackFingerprints = new Map<RunnerAccountVendor, string>(
    [...hydratedCatalog.entries()].map(([v, h]) => [v, h.fingerprint]),
  );

  if (!ctx.disableHostProbes && targetVendors === null) {
    hydrateFastHostLogins({
      fallbackFingerprints,
      platform: ctx.platform,
      diskCache: cache.diskCache,
      hostLogins: ctx.hostLogins,
      getVendorOrderLength: (vendor) => ctx.vendors[vendor].order.length,
      getActiveAccountId: (vendor) => ctx.vendors[vendor].activeAccountId,
      canSignIn: (vendor) => typeof ctx.runtimes[vendor].login === 'function',
      persistConfirmed: cache.persistConfirmed,
      onVendorSnapshot: ctx.onVendorSnapshot,
    });
    cache.flush();
  }

  const vendorEntries = await Promise.all(
    RUNNER_ACCOUNT_VENDORS.map(async (vendor) => {
      if (targetVendors !== null && !targetVendors.has(vendor)) {
        const preserved = ctx.cachedVendorSnapshot?.(vendor);
        return preserved !== undefined
          ? ([vendor, preserved] as [RunnerAccountVendor, MachineVendorAccounts])
          : null;
      }
      const runtime = ctx.runtimes[vendor];
      const installFn = runtime.installation;
      const installBudgetMs =
        ctx.platform === 'win32'
          ? ctx.probeTimeoutMs
          : Math.min(ctx.probeTimeoutMs, HOST_INSTALL_DISCOVERY_TIMEOUT_MS);
      const hydrated = hydratedCatalog.get(vendor);
      const inst =
        hydrated !== undefined
          ? hydrated.installation
          : !ctx.disableHostProbes && typeof installFn === 'function'
            ? await withTimeout(
                singleFlightRuntimeProbe(runtime, 'installation', () =>
                  installFn.call(runtime, { timeoutMs: installBudgetMs }),
                ),
                installBudgetMs,
                null,
              )
            : null;
      if (
        isRunnerOnlyAccountVendor(vendor) &&
        !isAvailableInstallationSnapshot(inst) &&
        ctx.vendors[vendor].order.length === 0
      ) {
        const known =
          inst === null && !ctx.disableHostProbes && typeof installFn === 'function'
            ? ctx.hostLogins.get(vendor)
            : undefined;
        if (known === undefined) return null;
        const vendorData: MachineVendorAccounts = {
          activeAccountId: ctx.vendors[vendor].activeAccountId,
          accounts: [],
          canSignIn: typeof runtime.login === 'function',
          detected: known.identity !== undefined ? { identity: known.identity } : {},
        };
        ctx.onVendorSnapshot?.(vendor, vendorData);
        return [vendor, vendorData] as [RunnerAccountVendor, MachineVendorAccounts];
      }
      const warmCacheHit =
        !forceRefresh &&
        hydrated !== undefined &&
        accountVendorSignsInOncePerRunner(vendor) &&
        ctx.vendors[vendor].order.length === 0 &&
        hasFreshWarmHostLoginCache({
          platform: ctx.platform,
          diskCache: cache.diskCache,
          vendor,
          fallbackFingerprint: hydrated.fingerprint,
        });
      if (
        vendor === 'doubao' &&
        ctx.deferSlowDoubao !== false &&
        !ctx.disableHostProbes &&
        ctx.vendors[vendor].order.length === 0
      ) {
        if (warmCacheHit) {
          const known = ctx.hostLogins.get(vendor) ?? null;
          const vendorData: MachineVendorAccounts = {
            activeAccountId: ctx.vendors[vendor].activeAccountId,
            accounts: [],
            canSignIn: typeof runtime.login === 'function',
            ...(known !== null
              ? { detected: known.identity !== undefined ? { identity: known.identity } : {} }
              : {}),
          };
          ctx.onVendorSnapshot?.(vendor, vendorData);
          return [vendor, vendorData] as [RunnerAccountVendor, MachineVendorAccounts];
        }
        const vendorData = deferSlowVendorProbe({
          vendor,
          known: ctx.hostLogins.get(vendor) ?? null,
          activeAccountId: ctx.vendors[vendor].activeAccountId,
          canSignIn: typeof runtime.login === 'function',
          detect: () => ctx.detectHostLogin(vendor, inst),
          persist: (identity) => {
            cache.persistConfirmed(vendor, identity, undefined, undefined, hydrated?.fingerprint);
            cache.flush();
          },
          onVendorSnapshot: ctx.onVendorSnapshot,
          notifyChange: () => ctx.notifyChange({ kind: 'progressive', vendor }),
        });
        return [vendor, vendorData] as [RunnerAccountVendor, MachineVendorAccounts];
      }
      await ctx.migrateCopiesToSystemLogin(vendor, inst);
      const detected = warmCacheHit
        ? (ctx.hostLogins.get(vendor) ?? null)
        : await ctx.detectHostLogin(vendor, inst);
      if (!warmCacheHit) {
        if (detected !== null) {
          cache.persistConfirmed(
            vendor,
            detected.identity,
            undefined,
            undefined,
            hydrated?.fingerprint,
          );
        } else {
          cache.persistSignedOut(vendor, ctx.hostLoginSeenOut.has(vendor), hydrated?.fingerprint);
        }
      }
      const cur = ctx.vendors[vendor];
      const probedEntries = await Promise.all(
        cur.order
          .map((id) => cur.accounts[id])
          .filter((m): m is StoredAccountMeta => m !== undefined)
          .map((meta) => ctx.probeAccount(vendor, meta, inst, undefined, options)),
      );
      const entries = ctx.deduplicateVendorAccounts(vendor, probedEntries);
      let activeAccountId = ctx.vendors[vendor].activeAccountId;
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
          ctx.setActive(vendor, healthy.id);
          activeAccountId = healthy.id;
        }
      }
      const heldNow =
        ctx.listVendorAccounts(vendor).some((m) => m.system === true) ||
        (accountVendorSignsInOncePerRunner(vendor) && ctx.vendors[vendor].order.length > 0);
      const effectiveDetected = heldNow ? null : detected;
      const vendorData: MachineVendorAccounts = {
        activeAccountId,
        accounts: [...entries],
        canSignIn: typeof runtime.login === 'function',
        ...(effectiveDetected !== null
          ? {
              detected:
                effectiveDetected.identity !== undefined
                  ? { identity: effectiveDetected.identity }
                  : {},
            }
          : {}),
      };
      ctx.onVendorSnapshot?.(vendor, vendorData);
      return [vendor, vendorData] as [RunnerAccountVendor, MachineVendorAccounts];
    }),
  );
  cache.flush();
  const out: Partial<Record<RunnerAccountVendor, MachineVendorAccounts>> = {};
  for (const entry of vendorEntries) {
    if (entry === null) continue;
    const [vendor, data] = entry;
    out[vendor] = data;
  }
  return out;
}
