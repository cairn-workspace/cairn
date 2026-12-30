import type { StreamRecordInput } from '@cairn/shared';
import type { OarStreamRecordPart } from './stream-mapper.js';

export type WorkerLifecyclePhase = 'active' | 'warm_idle' | 'disposed';

export type WorkerWarmRetention = 'reclaim_promptly' | 'preserve';

/** The phase persisted on disk, restored when a restarted daemon re-enters an existing worker. */
export type WorkerLifecycleState = WorkerLifecyclePhase;

/** The live native runtime session a worker lifecycle drives; its id survives dispose/resume. */
export interface WorkerSessionHandle {
  readonly nativeSessionId: string;
  dispose(): Promise<void>;
}

export interface WorkerLifecycleTimer {
  cancel(): void;
}

/** Injected so tests can drive TTL expiry deterministically without real sleeps. */
export interface WorkerLifecycleClock {
  now(): number;
  setTimer(delayMs: number, callback: () => void): WorkerLifecycleTimer;
}

export const realWorkerLifecycleClock: WorkerLifecycleClock = {
  now: () => Date.now(),
  setTimer(delayMs, callback) {
    const timeout = setTimeout(callback, delayMs);
    timeout.unref?.();
    return {
      cancel() {
        clearTimeout(timeout);
      },
    };
  },
};

const DEFAULT_KEEPALIVE_TTL_MS = 5 * 60 * 1000;
export const DEFAULT_OWNER_WAITING_KEEPALIVE_TTL_MS = 30 * 60 * 1000;
export const DEFAULT_FINISHED_KEEPALIVE_TTL_MS = 60 * 1000;

/** A stream record stamped with the epoch and append-order global sequence that own it. */
export interface OarBufferedRecord extends StreamRecordInput {
  readonly runEpoch: number;
  readonly globalSeq: number;
}

export interface WorkerPersistedState {
  readonly sessionId: string;
  readonly nativeSessionId: string;
  readonly runEpoch: number;
  readonly lastAckedGlobalSeq: number;
  /** Epoch-local oarSeq high-water mark; re-entry restores it so a seq is never reused. */
  readonly nextOarSeq: number;
  /** Phase this snapshot describes; an absent value means `active` (legacy snapshots). */
  readonly phase?: WorkerLifecycleState;
  /**
   * True from the moment a dispose starts until descendant cleanup finishes. A crash while
   * this marker is durable means re-entry must run the idempotent descendant cleanup again.
   */
  readonly cleanupPending?: boolean;
  readonly runtime?: string;
  readonly accountId?: string | null;
}

export interface WorkerLifecycleTransition {
  readonly sessionId: string;
  readonly from: WorkerLifecyclePhase;
  readonly to: WorkerLifecyclePhase;
  readonly runEpoch: number;
  readonly nativeSessionId: string;
}

export interface WorkerResumeResult {
  readonly runEpoch: number;
  readonly nativeSessionId: string;
  /** The buffered records above `lastAckedGlobalSeq` the new epoch must replay first. */
  readonly replayed: readonly OarBufferedRecord[];
}

export interface OarUnackedSpool {
  append(records: readonly OarBufferedRecord[]): void;
  trim(remaining: readonly OarBufferedRecord[]): void;
  discard(): void;
}

export interface OarWorkerLifecycleOptions {
  readonly sessionId: string;
  readonly handle: WorkerSessionHandle;
  /** Keepalive TTL before a warm-idle worker is disposed; defaults to 5 minutes. */
  readonly keepaliveTtlMs?: number;
  readonly ownerWaitingKeepaliveTtlMs?: number;
  readonly clock?: WorkerLifecycleClock;
  /** Highest global sequence already durable on the server; replay starts just past it. */
  readonly lastAckedGlobalSeq?: number;
  /** Unacked records recovered from storage, replayed on the next resume. */
  readonly unackedBuffer?: readonly OarBufferedRecord[];
  /** Epoch the persisted session last ran; a fresh lifecycle starts at 1. */
  readonly initialEpoch?: number;
  /** Phase the persisted session was in when the daemon stopped; defaults to `active`. */
  readonly initialState?: WorkerLifecycleState;
  /** Persisted native session id; when set it is authoritative over the supplied handle. */
  readonly initialNativeSessionId?: string | null;
  /** Persisted durable ack watermark; takes precedence over `lastAckedGlobalSeq`. */
  readonly initialLastAckedGlobalSeq?: number;
  /** Persisted epoch-local oarSeq high-water mark; prevents a restarted epoch replaying from 0. */
  readonly initialNextOarSeq?: number;
  readonly initialCleanupPending?: boolean;
  readonly runtime?: string;
  readonly accountId?: string | null;
  /** Kills the native session's descendants; invoked exactly once on dispose. */
  readonly cleanupDescendants?: (nativeSessionId: string) => Promise<void> | void;
  /** Reopens the persisted native session on resume when no handle is supplied. */
  readonly reopen?: (nativeSessionId: string) => Promise<WorkerSessionHandle> | WorkerSessionHandle;
  readonly persist?: (state: WorkerPersistedState) => void;
  readonly unackedSpool?: OarUnackedSpool;
  readonly onTransition?: (transition: WorkerLifecycleTransition) => void;
}

/**
 * Drives the 3-stage worker lifecycle: `active` -> `warm_idle` (keepalive TTL, zero
 * cold-start follow-up) -> `disposed` (dispose + descendant cleanup, ids persisted),
 * then `disposed` -> `active` on resume at the server-dispatched `runEpoch` with an
 * `unackedBuffer` replay filtered from `lastAckedGlobalSeq`.
 */
export class OarWorkerLifecycle {
  private lifecyclePhase: WorkerLifecyclePhase = 'active';
  private readonly keepaliveTtlMs: number;
  private readonly ownerWaitingKeepaliveTtlMs: number;
  private readonly clock: WorkerLifecycleClock;
  private readonly cleanupDescendants:
    | ((nativeSessionId: string) => Promise<void> | void)
    | undefined;
  private readonly reopen:
    | ((nativeSessionId: string) => Promise<WorkerSessionHandle> | WorkerSessionHandle)
    | undefined;
  private readonly persist: ((state: WorkerPersistedState) => void) | undefined;
  private readonly unackedSpool: OarUnackedSpool | undefined;
  private readonly onTransition: ((transition: WorkerLifecycleTransition) => void) | undefined;
  private readonly sessionId: string;
  private readonly runtime: string | undefined;
  private readonly accountId: string | null | undefined;
  private nativeId: string;

  private session: WorkerSessionHandle;
  private currentEpoch = 1;
  private nextOarSeq = 0;
  private nextGlobalSeq: number;
  private ackedGlobalSeq: number;
  private buffer: OarBufferedRecord[];
  private keepaliveTimer: WorkerLifecycleTimer | undefined;
  private warmIdleState: number | undefined;
  private warmRetentionValue: WorkerWarmRetention | undefined;
  private disposalStarted = false;
  private disposal: Promise<void> = Promise.resolve();
  private drainGeneration = 0;
  private resumeInFlight: Promise<WorkerResumeResult> | undefined;
  private cleanupPending = false;

  constructor(options: OarWorkerLifecycleOptions) {
    this.sessionId = options.sessionId;
    this.runtime = options.runtime;
    this.accountId = options.accountId;
    this.session = options.handle;
    this.nativeId = options.initialNativeSessionId ?? options.handle.nativeSessionId;
    this.keepaliveTtlMs = options.keepaliveTtlMs ?? DEFAULT_KEEPALIVE_TTL_MS;
    this.ownerWaitingKeepaliveTtlMs =
      options.ownerWaitingKeepaliveTtlMs ?? DEFAULT_OWNER_WAITING_KEEPALIVE_TTL_MS;
    this.clock = options.clock ?? realWorkerLifecycleClock;
    this.cleanupDescendants = options.cleanupDescendants;
    this.reopen = options.reopen;
    this.persist = options.persist;
    this.unackedSpool = options.unackedSpool;
    this.onTransition = options.onTransition;

    this.currentEpoch = options.initialEpoch ?? 1;
    this.ackedGlobalSeq = options.initialLastAckedGlobalSeq ?? options.lastAckedGlobalSeq ?? 0;
    this.buffer = [...(options.unackedBuffer ?? [])]
      .filter((record) => record.globalSeq > this.ackedGlobalSeq)
      .sort((a, b) => a.globalSeq - b.globalSeq);
    this.nextGlobalSeq =
      Math.max(this.ackedGlobalSeq, ...this.buffer.map((record) => record.globalSeq)) + 1;
    if ((options.unackedBuffer?.length ?? 0) > 0) this.unackedSpool?.trim(this.buffer);
    // After every record in an epoch has been acked the buffer is empty, so the persisted
    // high-water mark is what keeps oarSeq from restarting at 0.
    // The snapshot is only written on ack and phase changes, so records spooled since then hold
    // higher oarSeqs than it remembers: never hand one out again.
    this.nextOarSeq = Math.max(
      options.initialNextOarSeq ?? 0,
      this.nextOarSeqFor(this.currentEpoch),
    );

    this.lifecyclePhase = options.initialState ?? 'active';
    if (this.lifecyclePhase === 'disposed') {
      // Already torn down on disk: make drain() idempotent and resume() ready to reopen.
      // A crash may have stopped the previous process between `disposed` and descendant
      // cleanup, so re-running the (idempotent) cleanup here prevents orphaned processes.
      this.disposalStarted = true;
      if (options.initialCleanupPending === false) {
        this.cleanupPending = false;
        this.disposal = Promise.resolve();
      } else {
        this.cleanupPending = true;
        this.disposal = this.finishDescendantCleanup();
        this.disposal.catch(() => {});
      }
    } else if (this.lifecyclePhase === 'warm_idle') {
      this.warmIdleState = this.clock.now();
      this.keepaliveTimer = this.clock.setTimer(this.keepaliveTtlMs, () =>
        this.handleKeepaliveExpiry(),
      );
    }
  }

  get phase(): WorkerLifecyclePhase {
    return this.lifecyclePhase;
  }

  get runEpoch(): number {
    return this.currentEpoch;
  }

  get nativeSessionId(): string {
    return this.nativeId;
  }

  get lastAckedGlobalSeq(): number {
    return this.ackedGlobalSeq;
  }

  get unackedBuffer(): readonly OarBufferedRecord[] {
    return [...this.buffer];
  }

  /** When the worker last entered warm idle, or undefined while active/disposed. */
  get warmIdleSince(): number | undefined {
    return this.warmIdleState;
  }

  get warmRetention(): WorkerWarmRetention | undefined {
    return this.warmRetentionValue;
  }

  setWarmRetention(retention: WorkerWarmRetention, ttlMs?: number): void {
    this.warmRetentionValue = retention;
    if (this.lifecyclePhase !== 'warm_idle') return;
    this.cancelKeepalive();
    if (retention === 'preserve') return;
    const effectiveTtl = Math.min(this.keepaliveTtlMs, ttlMs ?? DEFAULT_FINISHED_KEEPALIVE_TTL_MS);
    const elapsed =
      this.warmIdleState !== undefined ? Math.max(0, this.clock.now() - this.warmIdleState) : 0;
    const remaining = Math.max(0, effectiveTtl - elapsed);
    this.keepaliveTimer = this.clock.setTimer(remaining, () => this.handleKeepaliveExpiry());
  }

  /** A keepalive keeps the live session warm for this long before it is disposed. */
  enterWarmIdle(options?: { readonly waitingForOwner?: boolean }): void {
    if (this.lifecyclePhase !== 'active') {
      throw new Error(`cannot enter warm idle while ${this.lifecyclePhase}`);
    }
    this.lifecyclePhase = 'warm_idle';
    this.warmIdleState = this.clock.now();
    // Durable immediately: a crash while warm must restore warm idle so the next
    // follow-up reuses the live session instead of paying a cold start.
    this.persist?.(this.snapshot());
    this.emitTransition('active', 'warm_idle');
    const ttlMs =
      options?.waitingForOwner === true ? this.ownerWaitingKeepaliveTtlMs : this.keepaliveTtlMs;
    this.keepaliveTimer = this.clock.setTimer(ttlMs, () => this.handleKeepaliveExpiry());
  }

  /** A follow-up during warm idle reuses the live session; no cold start, no epoch bump. */
  reuse(): void {
    if (this.lifecyclePhase !== 'warm_idle') {
      throw new Error(`cannot reuse a worker while ${this.lifecyclePhase}`);
    }
    this.cancelKeepalive();
    this.warmIdleState = undefined;
    this.warmRetentionValue = undefined;
    this.lifecyclePhase = 'active';
    // A restored warm-idle worker may have been handed a freshly opened session whose id
    // differs from the persisted native id. From reuse onward the live session is
    // authoritative: keep the durable id aligned so cleanup and snapshots act on it.
    this.nativeId = this.session.nativeSessionId;
    this.persist?.(this.snapshot());
    this.emitTransition('warm_idle', 'active');
  }

  /** Dispose now, whether warm or active, as on MemoryHold pressure or a self-update drain. */
  async drain(): Promise<void> {
    this.drainGeneration += 1;
    this.startDispose();
    await this.disposal;
    const inFlightResume = this.resumeInFlight;
    if (inFlightResume !== undefined) {
      await inFlightResume.catch(() => {});
      await this.disposal;
    }
  }

  /**
   * Move a disposed worker back to active: keep the server-dispatched epoch and the restored
   * epoch-local oarSeq, preserve the native id, and hand back the only records still unacked.
   */
  async resume(handle?: WorkerSessionHandle): Promise<WorkerResumeResult> {
    if (this.resumeInFlight !== undefined) {
      if (handle !== undefined) {
        throw new Error('cannot resume a worker while resume is already in progress');
      }
      return this.resumeInFlight;
    }
    if (this.lifecyclePhase !== 'disposed') {
      throw new Error(`cannot resume a worker while ${this.lifecyclePhase}`);
    }
    const startDrainGen = this.drainGeneration;
    const promise = this.runResume(handle, startDrainGen).finally(() => {
      if (this.resumeInFlight === promise) {
        this.resumeInFlight = undefined;
      }
    });
    this.resumeInFlight = promise;
    return promise;
  }

  private async runResume(
    handle: WorkerSessionHandle | undefined,
    startDrainGen: number,
  ): Promise<WorkerResumeResult> {
    await this.disposal;
    if (this.drainGeneration !== startDrainGen || this.lifecyclePhase !== 'disposed') {
      throw new Error('worker was drained while resume was pending');
    }
    const opened = await this.openForResume(handle);
    if (this.drainGeneration !== startDrainGen || this.lifecyclePhase !== 'disposed') {
      this.session = opened;
      this.cleanupPending = true;
      this.persist?.(this.snapshot());
      this.disposal = this.runDispose();
      await this.disposal;
      throw new Error('worker was drained while resume was pending');
    }
    this.session = opened;
    this.warmIdleState = undefined;
    this.disposalStarted = false;
    this.disposal = Promise.resolve();
    this.cleanupPending = false;
    this.lifecyclePhase = 'active';
    this.persist?.(this.snapshot());
    this.emitTransition('disposed', 'active');
    return {
      runEpoch: this.currentEpoch,
      nativeSessionId: this.nativeId,
      replayed: this.flushUnacked(),
    };
  }

  /** Stamp epoch-local oarSeq and append-order globalSeq onto each record part. */
  enqueue(parts: readonly OarStreamRecordPart[]): readonly OarBufferedRecord[] {
    if (this.lifecyclePhase !== 'active') {
      throw new Error(`cannot enqueue while ${this.lifecyclePhase}`);
    }
    const assigned = parts.map((part) => {
      const record: OarBufferedRecord = {
        ...part,
        runEpoch: this.currentEpoch,
        oarSeq: this.takeOarSeq(),
        globalSeq: this.nextGlobalSeq,
      };
      this.nextGlobalSeq += 1;
      return record;
    });
    this.buffer.push(...assigned);
    this.unackedSpool?.append(assigned);
    return assigned;
  }

  /** The single source of epoch-local oarSeqs: the spool, the pump and the server all key on it. */
  takeOarSeq(): number {
    const oarSeq = this.nextOarSeq;
    this.nextOarSeq += 1;
    return oarSeq;
  }

  /**
   * The server accepted every record up to `oarSeq`. Acks by the runner's own key: the server's
   * global sequence also counts server-owned records and says nothing about which of ours landed.
   */
  ackThroughOarSeq(oarSeq: number): void {
    let acked = this.ackedGlobalSeq;
    for (const record of this.buffer) {
      if (record.oarSeq <= oarSeq && record.globalSeq > acked) acked = record.globalSeq;
    }
    this.ack(acked);
  }

  /** Advance the durable watermark and drop every record at or below it from the buffer. */
  ack(lastAckedGlobalSeq: number): void {
    if (lastAckedGlobalSeq < this.ackedGlobalSeq) {
      throw new Error(
        `ack watermark regressed from ${this.ackedGlobalSeq} to ${lastAckedGlobalSeq}`,
      );
    }
    if (lastAckedGlobalSeq === this.ackedGlobalSeq && this.buffer.length === 0) return;
    this.ackedGlobalSeq = lastAckedGlobalSeq;
    this.buffer = this.buffer.filter((record) => record.globalSeq > lastAckedGlobalSeq);
    // Snapshot first: a crash before the trim leaves acked lines in the spool that the
    // snapshot's watermark filters out on reload; the other order would lose the watermark.
    this.persist?.(this.snapshot());
    this.unackedSpool?.trim(this.buffer);
  }

  discardUnacked(): void {
    this.unackedSpool?.discard();
  }

  /** The records still pending a server ack, in append order, for replay after resume. */
  flushUnacked(): readonly OarBufferedRecord[] {
    return this.buffer.filter((record) => record.globalSeq > this.ackedGlobalSeq);
  }

  snapshot(): WorkerPersistedState {
    return {
      sessionId: this.sessionId,
      nativeSessionId: this.nativeId,
      runEpoch: this.currentEpoch,
      lastAckedGlobalSeq: this.ackedGlobalSeq,
      nextOarSeq: this.nextOarSeq,
      phase: this.lifecyclePhase,
      cleanupPending: this.cleanupPending,
      ...(this.runtime !== undefined ? { runtime: this.runtime } : {}),
      ...(this.accountId !== undefined ? { accountId: this.accountId } : {}),
    };
  }

  /** Resolves once a started drain (including a keepalive timeout) has fully finished. */
  whenSettled(): Promise<void> {
    return this.disposal;
  }

  private handleKeepaliveExpiry(): void {
    if (this.lifecyclePhase !== 'warm_idle') return;
    this.startDispose();
  }

  private startDispose(): void {
    if (this.disposalStarted) return;
    this.disposalStarted = true;
    this.cancelKeepalive();
    const from = this.lifecyclePhase;
    this.lifecyclePhase = 'disposed';
    this.warmIdleState = undefined;
    this.warmRetentionValue = undefined;
    // Record the disposal intent and its pending marker before any async teardown so a
    // crash mid-dispose is recoverable, then hand listeners the real disposal promise:
    // a listener that calls resume() synchronously must wait for cleanup, not a stale
    // already-resolved disposal from an earlier epoch.
    this.cleanupPending = true;
    this.persist?.(this.snapshot());
    this.disposal = this.runDispose();
    this.disposal.catch(() => {});
    this.emitTransition(from, 'disposed');
  }

  private async runDispose(): Promise<void> {
    try {
      await this.session.dispose();
    } finally {
      await this.finishDescendantCleanup();
    }
  }

  private async finishDescendantCleanup(): Promise<void> {
    try {
      await this.cleanupDescendants?.(this.nativeId);
    } finally {
      this.cleanupPending = false;
      // Persist the settled disposed state only after teardown; the pending snapshot above
      // covers a crash before this point.
      this.persist?.(this.snapshot());
    }
  }

  private async openForResume(handle?: WorkerSessionHandle): Promise<WorkerSessionHandle> {
    const next = handle ?? (this.reopen ? await this.reopen(this.nativeId) : undefined);
    if (!next) {
      throw new Error('resume requires a worker handle or a reopen callback');
    }
    if (next.nativeSessionId !== this.nativeId) {
      throw new Error(
        `resume must preserve nativeSessionId ${this.nativeId}, got ${next.nativeSessionId}`,
      );
    }
    return next;
  }

  private cancelKeepalive(): void {
    this.keepaliveTimer?.cancel();
    this.keepaliveTimer = undefined;
  }

  private nextOarSeqFor(epoch: number): number {
    let next = 0;
    for (const record of this.buffer) {
      if (record.runEpoch === epoch && record.oarSeq >= next) next = record.oarSeq + 1;
    }
    return next;
  }

  private emitTransition(from: WorkerLifecyclePhase, to: WorkerLifecyclePhase): void {
    this.onTransition?.({
      sessionId: this.sessionId,
      from,
      to,
      runEpoch: this.currentEpoch,
      nativeSessionId: this.nativeId,
    });
  }
}

export type OarSessionLifecyclePhase = WorkerLifecyclePhase;
export type OarSessionLifecycleState = WorkerLifecycleState;
export type OarSessionHandle = WorkerSessionHandle;
export type OarSessionLifecycleOptions = OarWorkerLifecycleOptions;
export type OarSessionPersistedState = WorkerPersistedState;
export type OarSessionLifecycleTransition = WorkerLifecycleTransition;
export type OarSessionResumeResult = WorkerResumeResult;
export { OarWorkerLifecycle as OarSessionLifecycle };
