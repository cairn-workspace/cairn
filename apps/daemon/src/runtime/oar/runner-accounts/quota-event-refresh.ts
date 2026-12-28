import { singleFlightRuntimeProbe } from '@cairn/oar-runtime';
import { type AccountState, everyQuotaGroupHeld } from '@cairn/shared';
import { isAvailableInstallationSnapshot, withTimeout } from './probe.js';
import type { ProgressiveVendorCache } from './progressive-cache.js';
import {
  extractRetryAfterMs,
  isUsageRateLimitError,
  type QuotaRateLimitTracker,
} from './quota-refresh-policy.js';
import type {
  ProbedUsageRecord,
  RunnerAccountRuntime,
  RunnerAccountVendor,
  StoredVendorState,
} from './types.js';
import {
  canonicalUsageFingerprint,
  cloneUsage,
  mergeObservedUsageWindows,
  normalizeUsageWindows,
} from './usage-record.js';

const EVENT_QUOTA_COOLDOWN_MS = 10 * 60_000;
const EVENT_QUOTA_FAILURE_COOLDOWN_MS = 30 * 60_000;
const EVENT_QUOTA_EXHAUSTED_MIN_INTERVAL_MS = 60_000;
const EVENT_QUOTA_POST_EXHAUSTION_DELAY_MS = 30_000;
const EVENT_QUOTA_MAX_CONCURRENCY = 2;
const EVENT_QUOTA_MAX_QUEUED = 16;
const EVENT_QUOTA_UNSUPPORTED_BACKOFF_MS = 30 * 60_000;
const USAGE_RESET_SETTLE_MS = 30_000;
const FAILURE_COOLDOWN_STRIKES = 2;

export type EventQuotaTrigger =
  'panel_open' | 'workbench_visible' | 'tray_open' | 'manual_refresh' | 'exhausted';

type EventQuotaSkipReason =
  | 'inflight'
  | 'queued'
  | 'ineligible-state'
  | 'unsupported'
  | 'backoff'
  | 'cooldown'
  | 'untracked-account'
  | 'queue-full';

interface EventQuotaGateInput {
  readonly nowMs: number;
  readonly trigger: EventQuotaTrigger;
  readonly accountState: AccountState | undefined;
  readonly windows: readonly { usedPercent: number; resetsAt?: string }[] | undefined;
  readonly lastAttemptAt: number | undefined;
  readonly lastObservedAt: number | undefined;
  readonly consecutiveFailures: number;
  readonly rateLimitBlockedUntil: number | undefined;
  readonly unsupportedLatched: boolean;
  readonly pending: 'inflight' | 'queued' | undefined;
}

type EventQuotaGateDecision =
  { readonly action: 'probe' } | { readonly action: 'skip'; readonly reason: EventQuotaSkipReason };

export interface EventQuotaEnsureRequest {
  readonly vendor?: RunnerAccountVendor;
  readonly accountIds?: readonly string[];
  readonly trigger: EventQuotaTrigger;
}

export interface EventQuotaEnsureResult {
  readonly scheduled: string[];
  readonly deferred: string[];
  readonly skipped: Record<string, EventQuotaSkipReason>;
}

function hasSettledExhaustedWindowReset(
  windows: readonly { usedPercent: number; resetsAt?: string }[] | undefined,
  nowMs: number,
  lastAttemptAt: number | undefined,
): boolean {
  if (lastAttemptAt === undefined || windows === undefined) return false;
  for (const win of windows) {
    if (win.usedPercent < 100 || win.resetsAt === undefined) continue;
    const resetMs = Date.parse(win.resetsAt);
    if (!Number.isFinite(resetMs) || resetMs <= 0) continue;
    const settledAt = resetMs + USAGE_RESET_SETTLE_MS;
    if (nowMs >= settledAt && lastAttemptAt < settledAt) return true;
  }
  return false;
}

/**
 * Pure gate for event-driven narrow quota reads.
 * Probe-429 backoff (`rateLimitTracker`) throttles /usage reads only; it never
 * disables cached progress bars and never marks an account as limited.
 */
function decideEventQuotaGate(input: EventQuotaGateInput): EventQuotaGateDecision {
  if (input.pending === 'inflight') return { action: 'skip', reason: 'inflight' };
  if (input.pending === 'queued') return { action: 'skip', reason: 'queued' };
  if (input.accountState !== 'signed-in' && input.accountState !== 'limited') {
    return { action: 'skip', reason: 'ineligible-state' };
  }
  if (input.unsupportedLatched) return { action: 'skip', reason: 'unsupported' };
  if (input.rateLimitBlockedUntil !== undefined && input.nowMs < input.rateLimitBlockedUntil) {
    return { action: 'skip', reason: 'backoff' };
  }
  if (input.lastAttemptAt === undefined) return { action: 'probe' };

  const elapsedMs = Math.max(0, input.nowMs - input.lastAttemptAt);

  if (input.trigger === 'exhausted') {
    if (elapsedMs < EVENT_QUOTA_EXHAUSTED_MIN_INTERVAL_MS) {
      return { action: 'skip', reason: 'cooldown' };
    }
    if (input.lastObservedAt !== undefined && input.lastObservedAt > input.lastAttemptAt) {
      return { action: 'probe' };
    }
    return { action: 'skip', reason: 'cooldown' };
  }

  if (
    elapsedMs >=
    (input.consecutiveFailures >= FAILURE_COOLDOWN_STRIKES
      ? EVENT_QUOTA_FAILURE_COOLDOWN_MS
      : EVENT_QUOTA_COOLDOWN_MS)
  ) {
    return { action: 'probe' };
  }
  if (hasSettledExhaustedWindowReset(input.windows, input.nowMs, input.lastAttemptAt)) {
    return { action: 'probe' };
  }
  return { action: 'skip', reason: 'cooldown' };
}

interface EventQuotaRefresherDeps {
  readonly now: () => number;
  readonly log?: ((line: string) => void) | undefined;
  readonly probeTimeoutMs: number;
  readonly usageProbeTimeoutMs: number;
  readonly runtimes: Record<RunnerAccountVendor, RunnerAccountRuntime>;
  readonly vendors: () => Record<RunnerAccountVendor, StoredVendorState>;
  readonly lastProbedStates: Map<string, AccountState>;
  readonly lastProbedUsage: Map<string, ProbedUsageRecord>;
  readonly rateLimitTracker: QuotaRateLimitTracker;
  readonly progressive: ProgressiveVendorCache;
  readonly accountCliEnv: (
    vendor: RunnerAccountVendor,
    accountId: string,
  ) => Record<string, string>;
  readonly cachedAccountState: (
    vendor: RunnerAccountVendor,
    accountId: string,
  ) => AccountState | undefined;
  readonly notifyObserved: () => void;
  readonly maxConcurrency?: number;
}

interface AttemptRecord {
  lastAttemptAt?: number;
  consecutiveFailures: number;
  unsupportedUntilMs?: number;
}

interface PendingWork {
  readonly key: string;
  readonly vendor: RunnerAccountVendor;
  readonly accountId: string;
  status: 'queued' | 'inflight';
  needsTailExhaust: boolean;
  readonly done: Promise<void>;
  readonly resolve: () => void;
}

interface ExhaustTimerEntry {
  readonly handle: ReturnType<typeof setTimeout>;
  readonly retriesLeft: number;
}

interface UsageProbeResult {
  readonly kind: string;
  readonly reason?: string;
  readonly rateLimited?: boolean;
  readonly plan?: string;
  readonly windows?: readonly {
    id?: string;
    name?: string;
    label?: string;
    durationMs?: number;
    scope?: { kind?: string; name?: string };
    usedPercent?: number;
    usedRatio?: number;
    resetsAt?: string;
  }[];
}

const TIMEOUT_SENTINEL: unique symbol = Symbol('event-quota-timeout');

/**
 * Narrow, event-triggered /usage refresher for Antigravity accounts.
 * Never runs on a timer interval, never calls listModels/login, and keeps the
 * last known cached bars on any failure, timeout, rate limit or re-auth result.
 */
export class EventQuotaRefresher {
  private readonly attempts = new Map<string, AttemptRecord>();
  private readonly pending = new Map<string, PendingWork>();
  private readonly queue: PendingWork[] = [];
  private readonly exhaustTimers = new Map<string, ExhaustTimerEntry>();
  private readonly idleWaiters = new Set<() => void>();
  private activeCount = 0;
  private disposed = false;

  constructor(private readonly deps: EventQuotaRefresherDeps) {}

  private maxConcurrency(): number {
    return Math.max(1, this.deps.maxConcurrency ?? EVENT_QUOTA_MAX_CONCURRENCY);
  }

  ensureFresh(request: EventQuotaEnsureRequest): EventQuotaEnsureResult {
    const empty: EventQuotaEnsureResult = { scheduled: [], deferred: [], skipped: {} };
    if (this.disposed) return empty;
    const vendor: RunnerAccountVendor = request.vendor ?? 'antigravity';
    const state = this.deps.vendors()[vendor];
    if (state === undefined) return empty;
    const candidateIds =
      request.accountIds !== undefined
        ? Array.from(new Set(request.accountIds))
        : Array.from(new Set([...state.order, ...Object.keys(state.accounts)]));

    const scheduled: string[] = [];
    const deferred: string[] = [];
    const skipped: Record<string, EventQuotaSkipReason> = {};
    for (const accountId of candidateIds) {
      const key = `${vendor}:${accountId}`;
      if (state.accounts[accountId] === undefined) {
        skipped[key] = 'untracked-account';
        continue;
      }
      if (request.trigger === 'exhausted') {
        if (this.deferExhaustedProbe(vendor, accountId)) {
          deferred.push(accountId);
        } else {
          skipped[key] = 'ineligible-state';
        }
        continue;
      }
      const decision = this.gate(vendor, accountId, request.trigger);
      if (decision.action === 'skip') {
        skipped[key] = decision.reason;
        continue;
      }
      if (this.enqueue(vendor, accountId)) scheduled.push(accountId);
      else skipped[key] = 'queue-full';
    }
    return { scheduled, deferred, skipped };
  }

  scheduleExhaustedRefresh(
    vendor: RunnerAccountVendor,
    accountId: string | null | undefined,
  ): void {
    if (this.disposed) return;
    const state = this.deps.vendors()[vendor];
    if (state === undefined) return;
    const resolvedId = accountId ?? state.activeAccountId ?? undefined;
    if (resolvedId === undefined || state.accounts[resolvedId] === undefined) return;
    this.deferExhaustedProbe(vendor, resolvedId);
  }

  whenIdle(): Promise<void> {
    if (this.activeCount === 0 && this.queue.length === 0 && this.pending.size === 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.idleWaiters.add(resolve);
    });
  }

  dispose(): void {
    this.disposed = true;
    for (const entry of this.exhaustTimers.values()) {
      clearTimeout(entry.handle);
    }
    this.exhaustTimers.clear();
    for (const item of this.queue.splice(0)) {
      this.pending.delete(item.key);
      item.resolve();
    }
    this.flushIdleWaiters();
  }

  private flushIdleWaiters(): void {
    if (this.activeCount !== 0 || this.queue.length !== 0 || this.pending.size !== 0) return;
    for (const resolve of Array.from(this.idleWaiters)) {
      this.idleWaiters.delete(resolve);
      resolve();
    }
  }

  private recordOf(key: string): AttemptRecord {
    const existing = this.attempts.get(key);
    if (existing !== undefined) return existing;
    const created: AttemptRecord = { consecutiveFailures: 0 };
    this.attempts.set(key, created);
    return created;
  }

  private nowMs(): number {
    const value = this.deps.now();
    return Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
  }

  private gate(
    vendor: RunnerAccountVendor,
    accountId: string,
    trigger: EventQuotaTrigger,
  ): EventQuotaGateDecision {
    const key = `${vendor}:${accountId}`;
    const rec = this.attempts.get(key);
    const pending = this.pending.get(key);
    const nowMs = this.nowMs();
    const cached = this.deps.lastProbedUsage.get(key);
    return decideEventQuotaGate({
      nowMs,
      trigger,
      accountState: this.deps.cachedAccountState(vendor, accountId),
      windows: cached?.usage.windows,
      lastAttemptAt: rec?.lastAttemptAt,
      lastObservedAt: cached?.lastObservedAt,
      consecutiveFailures: rec?.consecutiveFailures ?? 0,
      rateLimitBlockedUntil: this.deps.rateLimitTracker.blockedUntil(key),
      unsupportedLatched: nowMs < (rec?.unsupportedUntilMs ?? 0),
      pending: pending?.status,
    });
  }

  private deferExhaustedProbe(vendor: RunnerAccountVendor, accountId: string): boolean {
    if (this.disposed) return false;
    const accountState = this.deps.cachedAccountState(vendor, accountId);
    if (accountState !== 'signed-in' && accountState !== 'limited') return false;
    const key = `${vendor}:${accountId}`;
    if (this.pending.has(key) || this.exhaustTimers.has(key)) return true;
    this.scheduleExhaustTimer(vendor, accountId, EVENT_QUOTA_POST_EXHAUSTION_DELAY_MS, 1);
    return true;
  }

  private scheduleExhaustTimer(
    vendor: RunnerAccountVendor,
    accountId: string,
    delayMs: number,
    retriesLeft: number,
  ): void {
    if (this.disposed) return;
    const key = `${vendor}:${accountId}`;
    const handle = setTimeout(() => {
      this.exhaustTimers.delete(key);
      if (this.disposed) return;
      const decision = this.gate(vendor, accountId, 'exhausted');
      if (decision.action === 'probe') {
        this.enqueue(vendor, accountId);
        return;
      }
      if (
        decision.reason === 'cooldown' &&
        retriesLeft > 0 &&
        this.deps.rateLimitTracker.blockedUntil(key) === undefined
      ) {
        const lastAttemptAt = this.attempts.get(key)?.lastAttemptAt ?? 0;
        const elapsedMs = Math.max(0, this.nowMs() - lastAttemptAt);
        const remainingMs = Math.max(
          1_000,
          Math.min(
            EVENT_QUOTA_EXHAUSTED_MIN_INTERVAL_MS,
            EVENT_QUOTA_EXHAUSTED_MIN_INTERVAL_MS - elapsedMs + 250,
          ),
        );
        this.scheduleExhaustTimer(vendor, accountId, remainingMs, retriesLeft - 1);
      }
    }, delayMs);
    handle.unref?.();
    this.exhaustTimers.set(key, { handle, retriesLeft });
  }

  private enqueue(vendor: RunnerAccountVendor, accountId: string): boolean {
    if (this.disposed) return false;
    const key = `${vendor}:${accountId}`;
    if (this.pending.has(key)) return true;
    if (this.queue.length >= EVENT_QUOTA_MAX_QUEUED) return false;
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const item: PendingWork = {
      key,
      vendor,
      accountId,
      status: 'queued',
      needsTailExhaust: false,
      done,
      resolve: resolveDone,
    };
    this.pending.set(key, item);
    this.queue.push(item);
    this.pump();
    return true;
  }

  private pump(): void {
    while (!this.disposed && this.activeCount < this.maxConcurrency() && this.queue.length > 0) {
      const item = this.queue.shift();
      if (item === undefined) break;
      if (item.status !== 'queued') continue;
      item.status = 'inflight';
      this.activeCount += 1;
      void this.probeOne(item)
        .catch((error: unknown) => {
          this.deps.log?.(
            `event quota refresh ${item.key} failed: ${error instanceof Error ? error.name : 'error'}`,
          );
        })
        .finally(() => {
          this.activeCount -= 1;
          this.pending.delete(item.key);
          item.resolve();
          this.pump();
          if (item.needsTailExhaust && !this.disposed) {
            this.deferExhaustedProbe(item.vendor, item.accountId);
          }
          this.flushIdleWaiters();
        });
    }
  }

  private markNonRateFailure(key: string): void {
    this.recordOf(key).consecutiveFailures += 1;
  }

  private async probeOne(item: PendingWork): Promise<void> {
    const { vendor, accountId, key } = item;
    if (this.disposed) return;
    const meta = this.deps.vendors()[vendor]?.accounts[accountId];
    if (meta === undefined) return;

    const blockedUntil = this.deps.rateLimitTracker.blockedUntil(key);
    if (blockedUntil !== undefined && this.nowMs() < blockedUntil) return;

    const runtime = this.deps.runtimes[vendor];
    if (typeof runtime.accountUsage !== 'function' || typeof runtime.installation !== 'function') {
      this.markNonRateFailure(key);
      return;
    }

    const attemptStartMs = this.nowMs();
    const attemptRecord = this.recordOf(key);
    // Stamp attempt time before any await so failures, timeouts and rate limits
    // never trigger a tight retry loop on the next panel open.
    attemptRecord.lastAttemptAt = attemptStartMs;

    const installationFn = runtime.installation;
    const inst: unknown = await withTimeout(
      singleFlightRuntimeProbe(
        runtime,
        'installation',
        () => installationFn.call(runtime, { timeoutMs: this.deps.probeTimeoutMs }),
        { maxInFlightMs: this.deps.probeTimeoutMs },
      ),
      this.deps.probeTimeoutMs,
      null,
    ).catch(() => null);

    if (!isAvailableInstallationSnapshot(inst)) {
      this.markNonRateFailure(key);
      return;
    }
    if (this.deps.vendors()[vendor]?.accounts[accountId] === undefined) return;

    const env = this.deps.accountCliEnv(vendor, accountId);
    // withTimeout resolves rejections to fallback by design; pre-wrap into a tagged
    // outcome so probe rejections (notably HTTP 429) keep their error payload here.
    type UsageOutcome =
      | { readonly ok: true; readonly value: UsageProbeResult }
      | { readonly ok: false; readonly error: unknown };
    const outcome = await withTimeout<UsageOutcome | typeof TIMEOUT_SENTINEL>(
      Promise.resolve()
        .then(() =>
          (
            runtime.accountUsage as unknown as (
              installation: unknown,
              opts?: { env?: Record<string, string>; timeoutMs?: number },
            ) => Promise<UsageProbeResult>
          ).call(runtime, inst, { env, timeoutMs: this.deps.usageProbeTimeoutMs }),
        )
        .then(
          (value): UsageOutcome => ({ ok: true, value }),
          (error: unknown): UsageOutcome => ({ ok: false, error }),
        ),
      this.deps.usageProbeTimeoutMs,
      TIMEOUT_SENTINEL,
    ).catch((error: unknown): UsageOutcome => ({ ok: false, error }));

    if (outcome === TIMEOUT_SENTINEL) {
      this.markNonRateFailure(key);
      return;
    }
    if (!outcome.ok) {
      if (isUsageRateLimitError(outcome.error)) {
        const backoff = this.deps.rateLimitTracker.recordRateLimit(
          key,
          this.nowMs(),
          extractRetryAfterMs(outcome.error, this.nowMs()),
        );
        this.deps.log?.(
          `antigravity /usage probe rate_limited for ${accountId} (strike ${backoff.strikes}); backoff ${Math.round(backoff.delayMs / 1000)}s`,
        );
      } else {
        this.markNonRateFailure(key);
      }
      return;
    }
    const result = outcome.value;

    if (result === null || typeof result !== 'object') {
      this.markNonRateFailure(key);
      return;
    }

    if (result.kind === 'unsupported') {
      attemptRecord.unsupportedUntilMs = this.nowMs() + EVENT_QUOTA_UNSUPPORTED_BACKOFF_MS;
      attemptRecord.consecutiveFailures = 0;
      this.deps.log?.(
        `antigravity /usage unsupported (${result.reason ?? 'unknown'}); backing off`,
      );
      return;
    }

    if (result.kind === 'reauth_required') {
      this.markNonRateFailure(key);
      return;
    }

    if (result.kind !== 'available') {
      if (isUsageRateLimitError(result)) {
        this.deps.rateLimitTracker.recordRateLimit(key, this.nowMs(), undefined);
      } else {
        this.markNonRateFailure(key);
      }
      return;
    }

    const latestVendors = this.deps.vendors()[vendor];
    const latestMeta = latestVendors?.accounts[accountId];
    if (this.disposed || latestVendors === undefined || latestMeta === undefined) return;
    const liveState = this.deps.cachedAccountState(vendor, accountId);
    if (liveState === 'signed-out' || liveState === 'expired' || liveState === 'suspended') return;

    attemptRecord.consecutiveFailures = 0;
    attemptRecord.unsupportedUntilMs = undefined;
    this.deps.rateLimitTracker.recordSuccess(key);

    const probedWindows = normalizeUsageWindows(result.windows ?? []);
    const prevRecord = this.deps.lastProbedUsage.get(key);
    const hasNewerObservation =
      prevRecord?.lastObservedAt !== undefined &&
      prevRecord.lastObservedAt > attemptStartMs &&
      prevRecord.observedWindows !== undefined;
    const effectiveWindows = hasNewerObservation
      ? mergeObservedUsageWindows(probedWindows, prevRecord.observedWindows)
      : probedWindows.length > 0
        ? probedWindows
        : (prevRecord?.usage.windows ?? []);

    const prevState =
      this.deps.lastProbedStates.get(key) ??
      liveState ??
      (latestMeta.lastIdentity !== undefined ? 'signed-in' : undefined);
    let nextState: AccountState =
      prevState === undefined ||
      prevState === 'unknown' ||
      prevState === 'signed-out' ||
      prevState === 'expired' ||
      prevState === 'suspended'
        ? 'signed-in'
        : prevState;
    if (result.rateLimited === true && nextState === 'signed-in') {
      nextState = 'limited';
    } else if (
      result.rateLimited === false &&
      nextState === 'limited' &&
      !everyQuotaGroupHeld(latestMeta, this.nowMs())
    ) {
      const stillExhausted = effectiveWindows.some((w) => {
        if (w.scope?.kind !== 'account' || w.usedPercent < 100) return false;
        if (w.resetsAt === undefined) return true;
        const resetMs = Date.parse(w.resetsAt);
        return !Number.isFinite(resetMs) || resetMs <= 0 || resetMs > this.nowMs();
      });
      if (!stillExhausted) nextState = 'signed-in';
    }
    if (
      hasNewerObservation &&
      this.deps.lastProbedStates.get(key) === 'limited' &&
      nextState === 'signed-in'
    ) {
      nextState = 'limited';
    }

    const updatedAtMs = this.nowMs();
    const plan =
      typeof result.plan === 'string' && result.plan.trim() !== ''
        ? result.plan.trim().slice(0, 64)
        : latestMeta.lastPlan;
    const identity = latestMeta.lastIdentity;
    const fingerprintStr = canonicalUsageFingerprint({
      windows: effectiveWindows,
      state: nextState,
      plan,
      identity,
    });
    const nextUsage =
      prevRecord !== undefined && prevRecord.fingerprint === fingerprintStr
        ? cloneUsage(prevRecord.usage)
        : { windows: effectiveWindows, updatedAt: updatedAtMs };

    this.deps.lastProbedUsage.set(key, {
      fingerprint: fingerprintStr,
      usage: cloneUsage(nextUsage),
      lastActiveProbeAt: attemptStartMs,
      ...(prevRecord?.lastObservedAt !== undefined
        ? { lastObservedAt: prevRecord.lastObservedAt }
        : {}),
      ...(prevRecord?.observedWindows !== undefined
        ? { observedWindows: prevRecord.observedWindows }
        : {}),
    });
    this.deps.lastProbedStates.set(key, nextState);

    const existingEntry = this.deps.progressive
      .snapshot()
      [vendor]?.accounts.find((entry) => entry.id === accountId);
    if (existingEntry !== undefined) {
      this.deps.progressive.patchAccount(vendor, accountId, (entry) => ({
        ...entry,
        state: nextState,
        ...(plan !== undefined ? { plan } : {}),
        usage: cloneUsage(nextUsage),
      }));
    } else {
      this.deps.progressive.upsertAccount(
        vendor,
        {
          id: accountId,
          label: latestMeta.label,
          state: nextState,
          paused: latestMeta.paused,
          ...(identity !== undefined ? { identity } : {}),
          ...(plan !== undefined ? { plan } : {}),
          usage: cloneUsage(nextUsage),
        },
        latestVendors.activeAccountId,
        typeof runtime.login === 'function',
      );
    }

    this.deps.notifyObserved();

    if (hasNewerObservation) {
      item.needsTailExhaust = true;
    }
  }
}
