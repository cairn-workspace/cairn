import { type DoubaoUsageDeps, singleFlightRuntimeProbe } from '@cairn/oar-runtime';
import {
  type AccountState,
  everyQuotaGroupHeld,
  type MachineAccountQuotaSync,
} from '@cairn/shared';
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

/** How long a successful read counts as fresh: for an event nobody asked for, and for an owner who opens the accounts or presses refresh. */
const EVENT_QUOTA_COOLDOWN_MS = 10 * 60_000;
const OWNER_ASKED_COOLDOWN_MS = 60_000;
const EVENT_QUOTA_FAILURE_BASE_COOLDOWN_MS = 60_000;
const EVENT_QUOTA_FAILURE_MAX_COOLDOWN_MS = 5 * 60_000;
const EVENT_QUOTA_EXHAUSTED_MIN_INTERVAL_MS = 60_000;
const EVENT_QUOTA_POST_EXHAUSTION_DELAY_MS = 30_000;
const EVENT_QUOTA_MAX_CONCURRENCY = 4;
const EVENT_QUOTA_MAX_QUEUED = 16;
const EVENT_QUOTA_UNSUPPORTED_BACKOFF_MS = 30 * 60_000;
const USAGE_RESET_SETTLE_MS = 30_000;
const DOUBAO_HTTP_USAGE_TIMEOUT_MS = 15_000;
const TIMEOUT_ERROR_RE = /timed? ?out|ETIMEDOUT|TimeoutError|AbortError|aborted/i;

function isTimeoutError(error: unknown): boolean {
  if (error instanceof Error) {
    if (error.name === 'AbortError' || error.name === 'TimeoutError') return true;
    if (TIMEOUT_ERROR_RE.test(error.message)) return true;
  }
  return typeof error === 'string' && TIMEOUT_ERROR_RE.test(error);
}

function failureCooldownMs(consecutiveFailures: number): number {
  const exponent = Math.max(0, Math.min(10, consecutiveFailures - 1));
  return Math.min(
    EVENT_QUOTA_FAILURE_MAX_COOLDOWN_MS,
    EVENT_QUOTA_FAILURE_BASE_COOLDOWN_MS * 2 ** exponent,
  );
}

type QuotaSyncErrorKind = NonNullable<MachineAccountQuotaSync['lastError']>;

export type EventQuotaTrigger =
  'panel_open' | 'workbench_visible' | 'tray_open' | 'manual_refresh' | 'exhausted';

const OWNER_ASKED: ReadonlySet<EventQuotaTrigger> = new Set([
  'panel_open',
  'tray_open',
  'manual_refresh',
]);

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
  readonly lastError: QuotaSyncErrorKind | undefined;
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

  if (input.lastError === 'rate_limited') return { action: 'probe' };

  const cooldownMs =
    input.consecutiveFailures > 0
      ? failureCooldownMs(input.consecutiveFailures)
      : OWNER_ASKED.has(input.trigger)
        ? OWNER_ASKED_COOLDOWN_MS
        : EVENT_QUOTA_COOLDOWN_MS;
  if (elapsedMs >= cooldownMs) {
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
  readonly resolveFreshPlan?: (
    accountId: string,
    usagePlan: string | undefined,
  ) => Promise<string | undefined>;
  readonly confirmPlan?: (vendor: RunnerAccountVendor, accountId: string, plan: string) => void;
  readonly doubaoUsageDeps?: DoubaoUsageDeps;
}

interface AttemptRecord {
  lastAttemptAt?: number;
  consecutiveFailures: number;
  unsupportedUntilMs?: number;
  lastError?: QuotaSyncErrorKind;
  lastPartial?: boolean;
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
    if (candidateIds.length > 0) this.deps.notifyObserved();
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
      lastError: rec?.lastError,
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
        (this.deps.rateLimitTracker.blockedUntil(key) ?? 0) <= this.nowMs()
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
          this.deps.notifyObserved();
        });
    }
  }

  getQuotaSync(vendor: RunnerAccountVendor, accountId: string): MachineAccountQuotaSync {
    const key = `${vendor}:${accountId}`;
    const nowMs = this.nowMs();
    const rec = this.attempts.get(key);
    const pending = this.pending.get(key);
    const lastAttemptAt = rec?.lastAttemptAt;
    let lastError: QuotaSyncErrorKind | undefined = rec?.lastError;
    let nextRetryAt: number | undefined;
    const blockedUntil = this.deps.rateLimitTracker.blockedUntil(key);
    if (blockedUntil !== undefined && blockedUntil > nowMs) {
      nextRetryAt = blockedUntil;
      lastError ??= 'rate_limited';
    } else if (rec?.unsupportedUntilMs !== undefined && rec.unsupportedUntilMs > nowMs) {
      nextRetryAt = rec.unsupportedUntilMs;
      lastError = 'unsupported';
    } else if (lastAttemptAt !== undefined && lastError !== 'rate_limited') {
      const failures = rec?.consecutiveFailures ?? 0;
      const cdMs = failures > 0 ? failureCooldownMs(failures) : EVENT_QUOTA_COOLDOWN_MS;
      const until = lastAttemptAt + cdMs;
      if (until > nowMs) nextRetryAt = until;
    }
    return {
      refreshing: pending !== undefined,
      ...(lastAttemptAt !== undefined ? { lastAttemptAt } : {}),
      ...(nextRetryAt !== undefined ? { nextRetryAt } : {}),
      ...(lastError !== undefined ? { lastError } : {}),
      ...(rec?.lastPartial ? { partial: true } : {}),
    };
  }

  clearAttemptRecord(vendor: RunnerAccountVendor, accountId: string): void {
    const key = `${vendor}:${accountId}`;
    if (this.pending.get(key)?.status === 'inflight') return;
    this.attempts.delete(key);
  }

  private markNonRateFailure(key: string, errorKind: QuotaSyncErrorKind = 'failed'): void {
    const rec = this.recordOf(key);
    rec.consecutiveFailures += 1;
    rec.lastError = errorKind;
    rec.lastPartial = false;
  }

  private async probeOne(item: PendingWork): Promise<void> {
    const { vendor, accountId, key } = item;
    if (this.disposed) return;
    const meta = this.deps.vendors()[vendor]?.accounts[accountId];
    if (meta === undefined) return;

    const blockedUntil = this.deps.rateLimitTracker.blockedUntil(key);
    if (blockedUntil !== undefined && this.nowMs() < blockedUntil) return;

    const runtime = this.deps.runtimes[vendor];
    const accountUsageFn = runtime.accountUsage;
    if (typeof accountUsageFn !== 'function' || typeof runtime.installation !== 'function') {
      this.markNonRateFailure(key);
      return;
    }

    const attemptStartMs = this.nowMs();
    const attemptRecord = this.recordOf(key);
    // Stamp attempt time before any await so failures, timeouts and rate limits
    // never trigger a tight retry loop on the next panel open.
    attemptRecord.lastAttemptAt = attemptStartMs;

    const httpOnlyUsage = vendor === 'doubao';
    const usageTimeoutMs = httpOnlyUsage
      ? Math.min(this.deps.usageProbeTimeoutMs, DOUBAO_HTTP_USAGE_TIMEOUT_MS)
      : this.deps.usageProbeTimeoutMs;
    let inst: unknown = {
      kind: 'available',
      via: 'executable',
      command: 'doubao-web-http',
    };
    if (!httpOnlyUsage) {
      const installationFn = runtime.installation as NonNullable<typeof runtime.installation>;
      inst = await withTimeout(
        singleFlightRuntimeProbe(
          runtime,
          'installation',
          () => installationFn.call(runtime, { timeoutMs: this.deps.probeTimeoutMs }),
          { maxInFlightMs: this.deps.probeTimeoutMs },
        ),
        this.deps.probeTimeoutMs,
        null,
      ).catch(() => null);
    }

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
          accountUsageFn.call(
            runtime,
            inst,
            { env, timeoutMs: usageTimeoutMs },
            httpOnlyUsage ? this.deps.doubaoUsageDeps : undefined,
          ),
        )
        .then(
          (value): UsageOutcome => ({ ok: true, value }),
          (error: unknown): UsageOutcome => ({ ok: false, error }),
        ),
      usageTimeoutMs,
      TIMEOUT_SENTINEL,
    ).catch((error: unknown): UsageOutcome => ({ ok: false, error }));

    if (outcome === TIMEOUT_SENTINEL) {
      this.markNonRateFailure(key, 'timeout');
      return;
    }
    if (!outcome.ok) {
      if (isUsageRateLimitError(outcome.error)) {
        const backoff = this.deps.rateLimitTracker.recordRateLimit(
          key,
          this.nowMs(),
          extractRetryAfterMs(outcome.error, this.nowMs()),
        );
        attemptRecord.lastError = 'rate_limited';
        this.deps.log?.(
          `${vendor} /usage probe rate_limited for ${accountId} (strike ${backoff.strikes}); backoff ${Math.round(backoff.delayMs / 1000)}s`,
        );
      } else {
        this.markNonRateFailure(key, isTimeoutError(outcome.error) ? 'timeout' : 'failed');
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
      attemptRecord.lastError = 'unsupported';
      this.deps.log?.(`${vendor} /usage unsupported (${result.reason ?? 'unknown'}); backing off`);
      return;
    }

    if (result.kind === 'reauth_required') {
      this.markNonRateFailure(key, 'auth');
      return;
    }

    if (result.kind !== 'available') {
      if (isUsageRateLimitError(result)) {
        this.deps.rateLimitTracker.recordRateLimit(
          key,
          this.nowMs(),
          extractRetryAfterMs(result, this.nowMs()),
        );
        attemptRecord.lastError = 'rate_limited';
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
    attemptRecord.lastError = undefined;
    attemptRecord.unsupportedUntilMs = undefined;
    this.deps.rateLimitTracker.recordSuccess(key);

    const freshPlanResolved =
      vendor === 'antigravity' && this.deps.resolveFreshPlan
        ? await this.deps.resolveFreshPlan(
            accountId,
            typeof result.plan === 'string' ? result.plan : undefined,
          )
        : undefined;
    if (this.disposed || attemptRecord.lastAttemptAt !== attemptStartMs) return;
    if (this.deps.vendors()[vendor]?.accounts[accountId] === undefined) return;

    const probedWindows = normalizeUsageWindows(result.windows ?? []);
    const prevRecord = this.deps.lastProbedUsage.get(key);
    const hasNewerObservation =
      prevRecord?.lastObservedAt !== undefined &&
      prevRecord.lastObservedAt > attemptStartMs &&
      prevRecord.observedWindows !== undefined;
    const planForWindows =
      (typeof freshPlanResolved === 'string' && freshPlanResolved.trim() !== ''
        ? freshPlanResolved.trim().slice(0, 64)
        : undefined) ??
      (typeof result.plan === 'string' && result.plan.trim() !== ''
        ? result.plan.trim().slice(0, 64)
        : latestMeta.lastPlan);
    const tierChanged =
      planForWindows !== undefined &&
      latestMeta.lastPlan !== undefined &&
      planForWindows !== latestMeta.lastPlan;

    let effectiveWindows: typeof probedWindows;
    let partial = false;
    if (hasNewerObservation) {
      effectiveWindows = mergeObservedUsageWindows(probedWindows, prevRecord.observedWindows);
    } else if (probedWindows.length === 0) {
      effectiveWindows = prevRecord?.usage.windows ?? [];
      partial = probedWindows.length === 0 && (prevRecord?.usage.windows.length ?? 0) > 0;
    } else if (
      !tierChanged &&
      prevRecord !== undefined &&
      probedWindows.length < prevRecord.usage.windows.length
    ) {
      const nowMs = this.nowMs();
      const presentIds = new Set(probedWindows.map((w) => w.id).filter(Boolean));
      const presentNames = new Set(probedWindows.map((w) => w.name).filter(Boolean));
      const keptMissing = prevRecord.usage.windows.filter((w) => {
        if (w.id && presentIds.has(w.id)) return false;
        if (!w.id && w.name && presentNames.has(w.name)) return false;
        if (w.resetsAt !== undefined) {
          const resetMs = Date.parse(w.resetsAt);
          if (Number.isFinite(resetMs) && resetMs <= nowMs) return false;
        }
        return true;
      });
      effectiveWindows = [...probedWindows, ...keptMissing];
      partial = keptMissing.length > 0;
    } else {
      effectiveWindows = probedWindows;
    }
    attemptRecord.lastPartial = partial;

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
    const plan = planForWindows;
    if (plan !== undefined && plan !== latestMeta.lastPlan) {
      this.deps.confirmPlan?.(vendor, accountId, plan);
    }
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

    if (hasNewerObservation) {
      item.needsTailExhaust = true;
    }
  }
}
