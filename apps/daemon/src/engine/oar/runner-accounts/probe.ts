import { existsSync, readFileSync } from 'node:fs';
import type { AvailableInstallation } from '@cairn/oar-runtime';
import {
  type OpencodeAuthProbeResult,
  probeAntigravityLocalEmail,
  probeAntigravityLocalPlanStatus,
  probeSafeEnv,
  resolveOarHarnessRuntime,
  runtimePrimaryStoreFile,
  singleFlightRuntimeProbe,
} from '@cairn/oar-runtime';
import {
  ACCOUNT_VENDOR_NAMES,
  type AccountState,
  accountSuspensionOf,
  accountVendorSignsInOncePerRunner,
  everyQuotaGroupHeld,
  idOfAccountIdIdentity,
  type MachineAccountEntry,
  type MachineAccountUsage,
  type MachineAccountUsageWindow,
  type OarRuntimeModel,
} from '@cairn/shared';
import type { ProviderCatalogCache } from '../provider-catalog-cache.js';
import { heldAccountState } from './held-state.js';
import { parseProbedLimitResets } from './limit-reset.js';
import { type AntigravityModelProbeCache, probeAccountModels } from './model-probe-cache.js';
import { logOnChange, probeCause } from './probe-log.js';
import {
  type AutoProbeQuotaSyncTracker,
  extractRetryAfterMs,
  isUsageRateLimitError,
  type QuotaRateLimitTracker,
  shouldProbeAccountUsage,
} from './quota-refresh-policy.js';
import { accountDisplayName, accountIdIdentityOf, withoutLastIdentity } from './storage.js';
import type {
  AccountSnapshotOptions,
  ProbedUsageRecord,
  RunnerAccountRuntime,
  RunnerAccountVendor,
  StateReason,
  StoredAccountMeta,
  StoredVendorState,
} from './types.js';
import {
  canonicalUsageFingerprint,
  cloneUsage,
  mergeObservedUsageWindows,
  normalizeUsageWindows,
} from './usage-record.js';

export function isAvailableInstallationSnapshot(inst: unknown): inst is AvailableInstallation {
  return Boolean(inst && typeof inst === 'object' && 'kind' in inst && inst.kind === 'available');
}

const AUTH_REJECTION =
  /\b(401|403)\b|unauthori[sz]ed|unauthenticated|not (logged|signed) in|(authentication|login|sign-?in) required|credentials? (were |was )?(rejected|revoked|invalid|expired)|(token|session) (is |was |has )?(expired|revoked|invalid)/i;

export function errorText(error: unknown): string {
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

export function isAuthRejection(error: unknown): boolean {
  const seen = new Set<unknown>();
  for (let cur: unknown = error; cur instanceof Error && !seen.has(cur); cur = cur.cause) {
    seen.add(cur);
    if (AUTH_REJECTION.test(cur.message)) return true;
  }
  return false;
}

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

export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  fallback: T,
): Promise<T> {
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

const EMAIL_LABEL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DEVIN_CLI_KEY_LINE = /^\s*windsurf_api_key\s*=\s*(?:"([^"]*)"|'([^']*)')\s*$/;

export function holdsDevinCliKey(raw: string): boolean {
  return raw.split(/\r?\n/).some((line) => {
    const match = DEVIN_CLI_KEY_LINE.exec(line);
    return (match?.[1] ?? match?.[2] ?? '').trim() !== '';
  });
}

export function devinCredentialsPathForEnv(
  env: Readonly<Record<string, string | undefined>>,
): string {
  const resolved = runtimePrimaryStoreFile(resolveOarHarnessRuntime('devin'), env);
  if (resolved === null)
    throw new Error('devinRuntime credentials store did not resolve a file path');
  return resolved;
}

export function probeDevinLocalAuth(probeEnv: Readonly<Record<string, string>>): {
  kind: 'logged_in' | 'logged_out' | 'unknown';
  detail?: string;
} {
  try {
    const credPath = devinCredentialsPathForEnv(probeEnv);
    if (!existsSync(credPath)) return { kind: 'logged_out' };
    return { kind: holdsDevinCliKey(readFileSync(credPath, 'utf8')) ? 'logged_in' : 'logged_out' };
  } catch (error) {
    return { kind: 'unknown', detail: error instanceof Error ? error.message : 'read failed' };
  }
}

export interface AntigravityPlanCacheEntry {
  readonly plan?: string;
  readonly expiresAt: number;
  readonly negativeKind?: 'auth-rejected' | 'signed-out' | 'timeout' | 'error';
  readonly failures?: number;
}

const ANTIGRAVITY_PLAN_CACHE_TTL_MS = 5 * 60_000;
const ANTIGRAVITY_PLAN_NEGATIVE_BASE_MS = 30_000;
const ANTIGRAVITY_PLAN_NEGATIVE_MAX_MS = 10 * 60_000;

export interface ProbeAccountContext {
  readonly runtimes: Record<RunnerAccountVendor, RunnerAccountRuntime>;
  readonly disableHostProbes: boolean;
  readonly probeTimeoutMs: number;
  readonly usageProbeTimeoutMs: number;
  readonly now: () => number;
  readonly log: ((line: string) => void) | undefined;
  readonly probeOpencodeAuth: (
    installation: AvailableInstallation,
    env: Record<string, string>,
  ) => Promise<OpencodeAuthProbeResult>;
  readonly vendors: Record<RunnerAccountVendor, StoredVendorState>;
  readonly accountGenerations: Map<string, number>;
  readonly lastProbedStates: Map<string, AccountState>;
  readonly lastLoggedStates: Map<string, string>;
  readonly lastProbedUsage: Map<string, ProbedUsageRecord>;
  readonly lastProbedModels?: Map<string, OarRuntimeModel[]>;
  readonly rateLimitTracker?: QuotaRateLimitTracker;
  readonly autoProbeSync?: AutoProbeQuotaSyncTracker;
  readonly antigravityPlanCache: Map<string, AntigravityPlanCacheEntry>;
  readonly antigravityModelProbeCache?: AntigravityModelProbeCache;
  readonly catalogCache?: ProviderCatalogCache;
  accountCliEnv(vendor: RunnerAccountVendor, accountId: string): Record<string, string>;
  saveState(): void;
}

export async function probeRunnerAccount(
  ctx: ProbeAccountContext,
  vendor: RunnerAccountVendor,
  meta: StoredAccountMeta,
  installation?: unknown,
  prefetchedAuth?: unknown,
  options?: AccountSnapshotOptions,
): Promise<MachineAccountEntry> {
  const accountKey = `${vendor}:${meta.id}`;
  const probeStartedAt = ctx.now();
  const forceRefresh = options?.forceRefresh ?? true;
  const startGen = (ctx.accountGenerations.get(accountKey) ?? 0) + 1;
  ctx.accountGenerations.set(accountKey, startGen);
  const isCurrentProbe = (): boolean => (ctx.accountGenerations.get(accountKey) ?? 0) === startGen;
  const runtime = ctx.runtimes[vendor];
  const probeEnv = probeSafeEnv(vendor, ctx.accountCliEnv(vendor, meta.id));

  const installFn = runtime.installation;
  let inst = ctx.disableHostProbes ? null : installation;
  if (!ctx.disableHostProbes && inst === undefined && typeof installFn === 'function') {
    inst = await withTimeout(
      singleFlightRuntimeProbe(runtime, 'installation', () =>
        installFn.call(runtime, { timeoutMs: ctx.probeTimeoutMs }),
      ),
      ctx.probeTimeoutMs,
      null,
    );
  }

  const availableInst = isAvailableInstallationSnapshot(inst) ? inst : null;
  const instAvailable = availableInst !== null;
  const authStatusFn = runtime.authStatus;

  const authBudgetMs =
    typeof runtime.accountUsage === 'function' ? ctx.usageProbeTimeoutMs : ctx.probeTimeoutMs;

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
                ctx.probeOpencodeAuth(inst as AvailableInstallation, probeEnv),
                ctx.probeTimeoutMs,
                null,
              )
            : Promise.resolve(null);

  const probeFailures: unknown[] = [];
  const usageFailures: unknown[] = [];
  let usageRateLimited = false;
  const recordUsageRateLimit = (source: unknown): void => {
    usageRateLimited = true;
    const retryAfterMs = extractRetryAfterMs(source, ctx.now());
    const backoff = ctx.rateLimitTracker?.recordRateLimit(accountKey, ctx.now(), retryAfterMs);
    if (backoff !== undefined) {
      ctx.log?.(
        `[accounts] ${vendor} ${meta.id} usage probe rate-limited (strike ${backoff.strikes}); backing off ${Math.round(backoff.delayMs / 1000)}s`,
      );
    }
  };
  const noteFailure = (error: unknown): null => {
    probeFailures.push(error);
    usageFailures.push(error);
    if (isUsageRateLimitError(error)) {
      recordUsageRateLimit(error);
    }
    return null;
  };
  const previousUsageRecord = ctx.lastProbedUsage.get(accountKey);
  const accountUsageFn = runtime.accountUsage;
  const shouldProbeUsage =
    availableInst !== null &&
    typeof accountUsageFn === 'function' &&
    shouldProbeAccountUsage({
      vendor,
      forceRefresh,
      ...(options?.manualRefresh !== undefined ? { manualRefresh: options.manualRefresh } : {}),
      nowMs: probeStartedAt,
      lastActiveProbeAt: previousUsageRecord?.lastActiveProbeAt,
      cachedUsage: previousUsageRecord?.usage,
      rateLimitBlockedUntil: ctx.rateLimitTracker?.blockedUntil(accountKey),
    });
  const usageTimeoutToken = Symbol('usage-timeout');
  const usagePromise =
    shouldProbeUsage && availableInst !== null && typeof accountUsageFn === 'function'
      ? withTimeout<unknown>(
          accountUsageFn(availableInst, {
            env: probeEnv,
            timeoutMs: ctx.usageProbeTimeoutMs,
          }).catch(noteFailure),
          ctx.usageProbeTimeoutMs,
          usageTimeoutToken,
        )
      : Promise.resolve<unknown>(null);

  const [authRaw, usageRawOrTimeout] = await Promise.all([authPromise, usagePromise]);
  const usageTimedOut = usageRawOrTimeout === usageTimeoutToken;
  const usageRaw = usageTimedOut ? null : usageRawOrTimeout;
  const nowMs = ctx.now();

  const hasAuthProbe =
    typeof authStatusFn === 'function' || vendor === 'devin' || vendor === 'opencode';

  let state: AccountState = 'unknown';
  let reason: StateReason =
    authRaw === null || authRaw === undefined
      ? availableInst === null
        ? 'no-cli'
        : hasAuthProbe
          ? 'timeout'
          : 'unsupported'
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
  let probedLimitResets: MachineAccountEntry['limitResets'];
  if (usageRaw && typeof usageRaw === 'object') {
    const rawKind = (usageRaw as { kind?: unknown }).kind;
    if (rawKind !== 'available' && isUsageRateLimitError(usageRaw)) {
      probeFailures.push(usageRaw);
      usageFailures.push(usageRaw);
      recordUsageRateLimit(usageRaw);
    }
    const u = usageRaw as {
      kind?: string;
      plan?: string;
      email?: string;
      rateLimited?: boolean;
      limitResets?: unknown;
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
    probedLimitResets = parseProbedLimitResets(u.limitResets);
    if (u.rateLimited === true && state === 'signed-in') {
      state = 'limited';
      reason = 'limited';
    }
    if (Array.isArray(u.windows) && u.windows.length > 0) {
      const windows = normalizeUsageWindows(u.windows);
      if (windows.length > 0) {
        probedWindows = windows;
      }
    }
  }

  if (
    vendor === 'antigravity' &&
    !ctx.disableHostProbes &&
    state === 'signed-in' &&
    identity === undefined
  ) {
    identity = probeAntigravityLocalEmail(probeEnv);
  }

  if (
    vendor === 'antigravity' &&
    !ctx.disableHostProbes &&
    state === 'signed-in' &&
    instAvailable
  ) {
    const command = (inst as { command?: unknown }).command;
    if (typeof command === 'string' && command.trim() !== '') {
      const cacheKey = `${meta.id}:${identity ?? ''}`;
      const cached = ctx.antigravityPlanCache.get(cacheKey);
      if (
        cached !== undefined &&
        (cached.negativeKind === 'auth-rejected' || cached.negativeKind === 'signed-out')
      ) {
        void 0;
      } else if (cached !== undefined && cached.expiresAt > nowMs) {
        if (cached.plan !== undefined) {
          plan = cached.plan;
        }
      } else {
        const probed = await probeAntigravityLocalPlanStatus(command, probeEnv, {
          timeoutMs: Math.min(ctx.probeTimeoutMs, 4_000),
        });
        if (probed.kind === 'ok') {
          plan = probed.plan;
          if (isCurrentProbe()) {
            ctx.antigravityPlanCache.set(cacheKey, {
              plan: probed.plan,
              expiresAt: nowMs + ANTIGRAVITY_PLAN_CACHE_TTL_MS,
            });
          }
        } else if (probed.kind === 'auth-rejected' || probed.kind === 'signed-out') {
          if (isCurrentProbe()) {
            ctx.antigravityPlanCache.set(cacheKey, {
              negativeKind: probed.kind,
              expiresAt: Number.POSITIVE_INFINITY,
            });
          }
        } else if (isCurrentProbe()) {
          const failures = (cached?.failures ?? 0) + 1;
          const backoffMs = Math.min(
            ANTIGRAVITY_PLAN_NEGATIVE_BASE_MS * 2 ** (failures - 1),
            ANTIGRAVITY_PLAN_NEGATIVE_MAX_MS,
          );
          ctx.antigravityPlanCache.set(cacheKey, {
            negativeKind: probed.kind,
            failures,
            expiresAt: nowMs + backoffMs,
          });
        }
      }
    }
  }

  const earlyMeta = ctx.vendors[vendor].accounts[meta.id] ?? meta;
  const earlyPreviousIdentity = earlyMeta.lastIdentity?.trim();
  const earlyProbedIdentity = identity?.trim();
  const earlyIdentityChanged =
    state !== 'signed-out' &&
    earlyMeta.system === true &&
    earlyPreviousIdentity !== undefined &&
    earlyProbedIdentity !== undefined &&
    earlyProbedIdentity !== '' &&
    earlyProbedIdentity.toLowerCase() !== 'default' &&
    earlyPreviousIdentity.toLowerCase() !== earlyProbedIdentity.toLowerCase();

  if (!earlyIdentityChanged && everyQuotaGroupHeld(meta, nowMs) && state === 'signed-in') {
    state = 'limited';
    reason = 'limited';
  }

  const modelProbe = await probeAccountModels({
    vendor,
    accountId: meta.id,
    identity,
    forceRefresh,
    earlyIdentityChanged,
    runtime,
    availableInst,
    probeEnv,
    probeTimeoutMs: ctx.probeTimeoutMs,
    catalogCache: ctx.catalogCache,
    modelProbeCache: ctx.antigravityModelProbeCache,
    isCurrentProbe,
    state,
    reason,
    probeFailures,
    withTimeout,
    isAuthRejection,
    failureReason,
  });
  state = modelProbe.state;
  reason = modelProbe.reason;

  const held = heldAccountState({
    probed: state,
    previous: earlyIdentityChanged ? undefined : ctx.lastProbedStates.get(accountKey),
    meta: earlyIdentityChanged ? undefined : ctx.vendors[vendor].accounts[meta.id],
    installation: inst,
    disableHostProbes: ctx.disableHostProbes,
  });
  if (held !== null) state = held;

  const seenSuspension = probeFailures
    .map((failure) => accountSuspensionOf(vendor, errorText(failure)))
    .find((found) => found !== null);
  const suspended =
    seenSuspension ??
    (earlyIdentityChanged ? undefined : ctx.vendors[vendor].accounts[meta.id]?.suspended);
  if (suspended !== undefined) {
    state = 'suspended';
    reason = 'suspended';
  }

  let identityChanged = earlyIdentityChanged;
  const currentProbe = isCurrentProbe();
  if (currentProbe) {
    const latestMeta = ctx.vendors[vendor].accounts[meta.id];
    if (latestMeta !== undefined) {
      if (state === 'signed-out') {
        const newlySuspended = seenSuspension !== undefined && !latestMeta.suspended;
        if (
          newlySuspended ||
          latestMeta.lastIdentity !== undefined ||
          latestMeta.lastPlan !== undefined
        ) {
          const { lastIdentity: _li, lastPlan: _lp, ...cleaned } = latestMeta;
          ctx.vendors[vendor] = {
            ...ctx.vendors[vendor],
            accounts: {
              ...ctx.vendors[vendor].accounts,
              [meta.id]: newlySuspended ? { ...cleaned, suspended: seenSuspension } : cleaned,
            },
          };
          ctx.saveState();
          if (newlySuspended) {
            ctx.log?.(`[accounts] ${vendor} ${meta.id} disabled by its provider`);
          }
        }
      } else {
        const storedIdentity = accountDisplayName({
          displayName: latestMeta.lastIdentity,
          plan: plan ?? latestMeta.lastPlan,
        });
        if (identity === undefined) identity = storedIdentity ?? idIdentity;
        const nextIdentity =
          identity !== undefined && identity.trim().toLowerCase() !== 'default'
            ? identity
            : storedIdentity !== undefined && storedIdentity.trim().toLowerCase() !== 'default'
              ? storedIdentity
              : identity;
        const previousIdentity = latestMeta.lastIdentity?.trim();
        identityChanged =
          latestMeta.system === true &&
          previousIdentity !== undefined &&
          nextIdentity !== undefined &&
          previousIdentity.toLowerCase() !== nextIdentity.toLowerCase();
        if (identityChanged) {
          ctx.lastProbedUsage.delete(accountKey);
          ctx.lastProbedModels?.delete(accountKey);
          ctx.rateLimitTracker?.clear(accountKey);
          ctx.autoProbeSync?.clear(accountKey);
          ctx.antigravityPlanCache.delete(`${meta.id}:${previousIdentity ?? ''}`);
        }
        if (plan === undefined && !identityChanged) plan = latestMeta.lastPlan;
        const nextPlan = identityChanged ? plan : (plan ?? latestMeta.lastPlan);
        const trimmedLabel = latestMeta.label.trim();
        const loweredLabel = trimmedLabel.toLowerCase();
        const trimmedNextIdentity = nextIdentity?.trim();
        const loweredNextIdentity = trimmedNextIdentity?.toLowerCase();
        const hasRealNextIdentity =
          trimmedNextIdentity !== undefined &&
          trimmedNextIdentity !== '' &&
          loweredNextIdentity !== 'default';
        const shouldUpgradeLabel =
          hasRealNextIdentity &&
          (loweredLabel === 'default' ||
            (latestMeta.system === true &&
              loweredLabel !== loweredNextIdentity &&
              (loweredLabel === previousIdentity?.toLowerCase() ||
                trimmedLabel === latestMeta.id ||
                trimmedLabel === ACCOUNT_VENDOR_NAMES[vendor] ||
                EMAIL_LABEL_PATTERN.test(trimmedLabel) ||
                idOfAccountIdIdentity(trimmedLabel) !== null)));
        const nextLabel = shouldUpgradeLabel ? trimmedNextIdentity : latestMeta.label;
        const newlySuspended =
          seenSuspension !== undefined && (identityChanged || !latestMeta.suspended);
        if (
          identityChanged ||
          newlySuspended ||
          nextIdentity !== latestMeta.lastIdentity ||
          nextPlan !== latestMeta.lastPlan ||
          nextLabel !== latestMeta.label
        ) {
          const baseMeta = identityChanged
            ? (({
                lastIdentity: _li,
                lastPlan: _lp,
                suspended: _s,
                limitedUntil: _lu,
                cooldownUntil: _cu,
                heldAt: _ha,
                groupHolds: _gh,
                modelHolds: _mh,
                ...rest
              }) => rest)(latestMeta)
            : withoutLastIdentity(latestMeta);
          const nextSuspended = identityChanged
            ? seenSuspension
            : (latestMeta.suspended ?? seenSuspension);
          ctx.vendors[vendor] = {
            ...ctx.vendors[vendor],
            accounts: {
              ...ctx.vendors[vendor].accounts,
              [meta.id]: {
                ...baseMeta,
                label: nextLabel,
                ...(nextIdentity !== undefined ? { lastIdentity: nextIdentity } : {}),
                ...(nextPlan !== undefined ? { lastPlan: nextPlan } : {}),
                ...(nextSuspended !== undefined ? { suspended: nextSuspended } : {}),
              },
            },
          };
          ctx.saveState();
          if (newlySuspended) {
            ctx.log?.(`[accounts] ${vendor} ${meta.id} disabled by its provider`);
          }
        }
      }
    }
  }

  if (identity === undefined) identity = idIdentity;

  let usage: MachineAccountUsage | undefined;
  const activeProbeTimestamp = Number.isFinite(nowMs) ? Math.max(0, Math.trunc(nowMs)) : 0;
  if (probedWindows !== undefined && probedWindows.length > 0) {
    if (currentProbe && !usageRateLimited) {
      ctx.rateLimitTracker?.recordSuccess(accountKey);
    }
    const existing =
      currentProbe && !identityChanged ? ctx.lastProbedUsage.get(accountKey) : undefined;
    const hasNewerObservation =
      existing?.lastObservedAt !== undefined &&
      existing.lastObservedAt > probeStartedAt &&
      existing.observedWindows !== undefined;
    const effectiveWindows = hasNewerObservation
      ? mergeObservedUsageWindows(probedWindows, existing.observedWindows)
      : probedWindows;
    const effectiveState =
      hasNewerObservation &&
      ctx.lastProbedStates.get(accountKey) === 'limited' &&
      state === 'signed-in'
        ? 'limited'
        : state;
    if (effectiveState !== state) {
      state = effectiveState;
      reason = 'limited';
    }
    const fingerprint = canonicalUsageFingerprint({
      windows: effectiveWindows,
      state,
      plan,
      identity,
    });
    if (existing !== undefined && existing.fingerprint === fingerprint) {
      usage = cloneUsage(existing.usage);
      if (currentProbe) {
        ctx.lastProbedUsage.set(accountKey, {
          ...existing,
          lastActiveProbeAt: activeProbeTimestamp,
        });
      }
    } else {
      const fresh: MachineAccountUsage = {
        windows: effectiveWindows,
        updatedAt: activeProbeTimestamp,
      };
      if (currentProbe) {
        ctx.lastProbedUsage.set(accountKey, {
          fingerprint,
          usage: cloneUsage(fresh),
          lastActiveProbeAt: activeProbeTimestamp,
          ...(hasNewerObservation
            ? {
                lastObservedAt: existing.lastObservedAt,
                observedWindows: existing.observedWindows,
              }
            : {}),
        });
      }
      usage = fresh;
    }
  } else if (!identityChanged && (held !== null || state === 'signed-in' || state === 'limited')) {
    const previous = ctx.lastProbedUsage.get(accountKey);
    if (previous !== undefined) {
      usage = cloneUsage(previous.usage);
      const freshUsageConfirmedAvailable =
        usageRaw !== null &&
        typeof usageRaw === 'object' &&
        (usageRaw as { kind?: unknown }).kind === 'available';
      if (
        (!shouldProbeUsage || !freshUsageConfirmedAvailable) &&
        state === 'signed-in' &&
        previous.usage.windows.some((w) => {
          if (w.scope?.kind !== 'account' || w.usedPercent < 100) return false;
          if (w.resetsAt === undefined) return true;
          const resetMs = Date.parse(w.resetsAt);
          return !Number.isFinite(resetMs) || resetMs <= 0 || resetMs > nowMs;
        })
      ) {
        state = 'limited';
        reason = 'limited';
      }
    }
  } else if (
    currentProbe &&
    (state === 'signed-out' || state === 'expired' || state === 'suspended')
  ) {
    ctx.lastProbedUsage.delete(accountKey);
    ctx.rateLimitTracker?.clear(accountKey);
    ctx.autoProbeSync?.clear(accountKey);
  }

  const usageSnapshotDetail = (raw: unknown): string | undefined => {
    if (!raw || typeof raw !== 'object') return undefined;
    const rec = raw as { kind?: unknown; reason?: unknown; message?: unknown; detail?: unknown };
    const reason =
      typeof rec.reason === 'string' && rec.reason.trim() !== '' ? rec.reason.trim() : undefined;
    if (rec.kind === 'reauth_required') {
      return reason !== undefined
        ? `Usage probe requires sign-in (${reason}).`
        : 'Usage probe requires sign-in.';
    }
    if (rec.kind === 'unsupported') {
      return reason !== undefined
        ? `Usage probe unsupported (${reason}).`
        : 'Usage probe unsupported.';
    }
    if (typeof rec.message === 'string' && rec.message.trim() !== '') return rec.message.trim();
    if (typeof rec.detail === 'string' && rec.detail.trim() !== '') return rec.detail.trim();
    return reason;
  };
  const accountInactive = state === 'signed-out' || state === 'expired' || state === 'suspended';
  if (shouldProbeUsage && !accountInactive && options?.onUsageOutcome !== undefined) {
    if (probedWindows !== undefined && probedWindows.length > 0) {
      options.onUsageOutcome({ ok: true });
    } else if (usageRateLimited) {
      const lastUsageFailure = usageFailures.at(-1);
      options.onUsageOutcome({
        ok: false,
        errorCode: 'rate_limited',
        detail:
          lastUsageFailure instanceof Error
            ? lastUsageFailure.message
            : (usageSnapshotDetail(lastUsageFailure) ?? 'Usage probe rate-limited.'),
      });
    } else if (usageTimedOut || usageFailures.some((e) => failureReason(e) === 'timeout')) {
      options.onUsageOutcome({
        ok: false,
        errorCode: 'timeout',
        detail: 'Usage probe timed out.',
      });
    } else {
      const lastUsageFailure = usageFailures.at(-1);
      options.onUsageOutcome({
        ok: false,
        errorCode: 'probe_failed',
        detail:
          lastUsageFailure instanceof Error
            ? lastUsageFailure.message
            : (usageSnapshotDetail(usageRaw) ?? 'Usage probe failed.'),
      });
    }
  }

  if (currentProbe) {
    ctx.lastProbedStates.set(accountKey, state);
    const answer = held === null ? state : 'unclear';
    const previous = ctx.lastLoggedStates.get(accountKey);
    const cause = probeCause(probeFailures.map(errorText));
    logOnChange(
      ctx.lastLoggedStates,
      accountKey,
      answer,
      ctx.log,
      held === null
        ? `[accounts] ${vendor} ${meta.id} ${previous ?? 'unseen'} -> ${state} (${reason}${state === 'unknown' ? cause : ''})`
        : `[accounts] ${vendor} ${meta.id} unclear (${reason}${cause}); keeping ${state}`,
    );
  }

  if (ctx.lastProbedModels !== undefined && currentProbe) {
    if (state === 'signed-out' || state === 'expired' || state === 'suspended') {
      ctx.lastProbedModels.delete(accountKey);
    } else if (modelProbe.models !== undefined && modelProbe.models.length > 0) {
      ctx.lastProbedModels.set(accountKey, modelProbe.models);
    }
  }
  const resolvedModels =
    state !== 'signed-in' && state !== 'limited'
      ? undefined
      : modelProbe.models !== undefined && modelProbe.models.length > 0
        ? modelProbe.models
        : !identityChanged
          ? ctx.lastProbedModels?.get(accountKey)
          : undefined;
  const resolvedMeta = currentProbe ? (ctx.vendors[vendor].accounts[meta.id] ?? meta) : meta;
  const activeModelHolds =
    resolvedMeta.modelHolds === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(resolvedMeta.modelHolds).filter(
            ([, hold]) =>
              (typeof hold.limitedUntil === 'number' && hold.limitedUntil > nowMs) ||
              (typeof hold.cooldownUntil === 'number' && hold.cooldownUntil > nowMs),
          ),
        );
  // Self-heal historical stale account-level holds on per-model vendors (e.g., CodeBuddy)
  // when usage windows confirm account-level credits are not exhausted.
  const healStaleAccountHold =
    vendor === 'codebuddy' &&
    state === 'limited' &&
    typeof resolvedMeta.limitedUntil === 'number' &&
    usage !== undefined &&
    usage.windows.length > 0 &&
    !usage.windows.some((w) => {
      if (w.usedPercent < 100) return false;
      if (w.resetsAt === undefined) return true;
      const resetMs = Date.parse(w.resetsAt);
      return !Number.isFinite(resetMs) || resetMs > nowMs;
    }) &&
    resolvedMeta.limitedUntil <= nowMs;
  return {
    id: resolvedMeta.id,
    label: resolvedMeta.label,
    ...(identity !== undefined ? { identity } : {}),
    state: healStaleAccountHold ? 'signed-in' : state,
    ...(suspended?.appealUrl !== undefined ? { appealUrl: suspended.appealUrl } : {}),
    ...(resolvedMeta.system === true || accountVendorSignsInOncePerRunner(vendor)
      ? { hostLogin: true as const }
      : {}),
    ...(plan !== undefined ? { plan } : {}),
    ...(usage !== undefined ? { usage } : {}),
    ...(resolvedModels !== undefined && resolvedModels.length > 0
      ? { models: resolvedModels }
      : {}),
    ...(probedLimitResets !== undefined ? { limitResets: probedLimitResets } : {}),
    paused: resolvedMeta.paused,
    ...(resolvedMeta.limitedUntil !== undefined && !healStaleAccountHold
      ? { limitedUntil: resolvedMeta.limitedUntil }
      : {}),
    ...(resolvedMeta.cooldownUntil !== undefined
      ? { cooldownUntil: resolvedMeta.cooldownUntil }
      : {}),
    ...(resolvedMeta.heldAt !== undefined ? { heldAt: resolvedMeta.heldAt } : {}),
    ...(resolvedMeta.groupHolds !== undefined ? { groupHolds: resolvedMeta.groupHolds } : {}),
    ...(activeModelHolds !== undefined && Object.keys(activeModelHolds).length > 0
      ? { modelHolds: activeModelHolds }
      : {}),
  };
}
