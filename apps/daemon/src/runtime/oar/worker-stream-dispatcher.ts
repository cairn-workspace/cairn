import { totalmem } from 'node:os';
import { askSideQuestion, resolveOarHarnessRuntime } from '@cairn/oar-runtime';
import {
  isOarSessionCloseRejection,
  isTerminalOarAppendError,
} from '@cairn/oar-runtime/record-pump';
import type {
  MachineOarSessionStatusBody,
  MachineOarWorkerAbortEvent,
  MachineOarWorkerControlEvent,
  MachineOarWorkerControlResultBody,
  MachineOarWorkerDisposeEvent,
  MachineOarWorkerEvent,
  MachineOarWorkerInputEvent,
  MachineOarWorkerStopTaskEvent,
  StreamAppendRequest,
  StreamAppendResponse,
} from '@cairn/shared';
import {
  type MemoryPressureLevel,
  resolveMemoryHoldThresholds,
} from '../../backend/memory-hold.js';
import { probeAvailableMemoryBytes } from '../../memory-probe.js';
import {
  type OarWorkerAdapterOptions,
  OarWorkerControl,
  type OarWorkerRunInput,
  type OarWorkerRunResult,
  runOarWorkerSession,
} from './worker-adapter.js';

export type OarWorkerSessionRunner = (
  input: OarWorkerRunInput,
  options: OarWorkerAdapterOptions,
) => Promise<OarWorkerRunResult>;

const DEFAULT_QUEUE_HEARTBEAT_MS = 25_000;
const DEFAULT_PRESSURE_POLL_MS = 5_000;
const DEFAULT_MEMORY_PROBE_CACHE_MS = 2_000;

/**
 * Returns an explicit static worker concurrency cap only when configured via
 * `CAIRN_MAX_CONCURRENT_WORKERS`. By default returns `null` (no static worker count
 * cap), because most LLM workers are I/O-bound and backpressure is driven dynamically
 * by real-time host memory pressure instead of a fixed per-machine count limit.
 */
export function resolveMaxConcurrentWorkers(options?: {
  readonly env?: Readonly<Record<string, string | undefined>>;
}): number | null {
  const env = options?.env ?? process.env;
  const raw = env.CAIRN_MAX_CONCURRENT_WORKERS?.trim();
  if (raw !== undefined && raw !== '') {
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed >= 1) return parsed;
  }
  return null;
}

export interface OarWorkerDispatcherOptions {
  readonly append: (input: StreamAppendRequest) => Promise<StreamAppendResponse>;
  readonly reportStatus: (input: MachineOarSessionStatusBody) => Promise<unknown>;
  readonly runSession?: OarWorkerSessionRunner;
  readonly adapter?: Omit<OarWorkerAdapterOptions, 'append' | 'reportStatus'>;
  readonly reportControlResult?: (
    sessionId: string,
    body: MachineOarWorkerControlResultBody,
  ) => Promise<unknown>;
  readonly onError?: (error: unknown, sessionId: string) => void;
  readonly maxConcurrentWorkers?: number | null;
  readonly queueHeartbeatMs?: number;
  readonly pressurePollMs?: number;
  readonly memoryProbeCacheMs?: number;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly availableMemoryBytes?: () => number;
  readonly totalMemoryBytes?: () => number;
}

function isTerminalStatus(status: MachineOarSessionStatusBody['status']): boolean {
  return status === 'completed' || status === 'failed';
}

export interface OarWorkerInput {
  readonly text: string;
  readonly clientMessageId?: string;
}

/** Buffered live input for one worker session; close() releases waiters at completion/shutdown. */
export class OarWorkerInputQueue {
  private readonly items: OarWorkerInput[] = [];
  private readonly waiters: Array<(value: OarWorkerInput | null) => void> = [];
  private closed = false;

  push(input: OarWorkerInput): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter(input);
    else this.items.push(input);
  }

  next(): Promise<OarWorkerInput | null> {
    const item = this.items.shift();
    if (item !== undefined) return Promise.resolve(item);
    if (this.closed) return Promise.resolve(null);
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.items.length = 0;
    for (const waiter of this.waiters.splice(0)) waiter(null);
  }
}

export interface OarWorkerHeldSession {
  sessionId: string;
  runEpoch: number;
  phase: string;
  terminal?: boolean;
}

class DispatchWorkerControl extends OarWorkerControl {
  constructor(private readonly onWarmIdleChange: (warm: boolean) => void) {
    super();
  }

  override setWarmIdle(warm: boolean): void {
    const prev = this.warmIdle;
    super.setWarmIdle(warm);
    if (prev !== warm) this.onWarmIdleChange(warm);
  }
}

interface QueuedStart {
  readonly event: MachineOarWorkerEvent;
  readonly heartbeatTimer: ReturnType<typeof setInterval> | null;
}

export class OarWorkerSessionDispatcher {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly inputQueues = new Map<string, Map<number, OarWorkerInputQueue>>();
  private readonly controls = new Map<string, Map<number, OarWorkerControl>>();
  private readonly runningEpochs = new Set<string>();
  private readonly abortedEpochs = new Set<string>();
  private readonly pendingTerminals = new Map<string, MachineOarSessionStatusBody>();
  private accepting = true;
  private holdingNewWork = false;
  private readonly heldStarts = new Map<string, MachineOarWorkerEvent>();
  private readonly queuedStarts = new Map<string, QueuedStart>();
  private readonly maxConcurrentWorkers: number | null;
  private readonly queueHeartbeatMs: number;
  private readonly pressurePollMs: number;
  private readonly memoryProbeCacheMs: number;
  private pressurePollTimer: ReturnType<typeof setInterval> | null = null;
  private lastMemoryProbe: { readonly at: number; readonly level: MemoryPressureLevel } | null =
    null;

  constructor(private readonly options: OarWorkerDispatcherOptions) {
    const configured = options.maxConcurrentWorkers;
    this.maxConcurrentWorkers =
      configured === null
        ? null
        : configured !== undefined && Number.isInteger(configured) && configured >= 1
          ? configured
          : resolveMaxConcurrentWorkers({
              ...(options.env !== undefined ? { env: options.env } : {}),
            });
    const hb = options.queueHeartbeatMs;
    this.queueHeartbeatMs =
      hb !== undefined && Number.isFinite(hb) && hb >= 10
        ? Math.floor(hb)
        : DEFAULT_QUEUE_HEARTBEAT_MS;
    const poll = options.pressurePollMs;
    this.pressurePollMs =
      poll !== undefined && Number.isFinite(poll) && poll >= 10
        ? Math.floor(poll)
        : DEFAULT_PRESSURE_POLL_MS;
    const cacheMs = options.memoryProbeCacheMs;
    this.memoryProbeCacheMs =
      cacheMs !== undefined && Number.isFinite(cacheMs) && cacheMs >= 0
        ? Math.floor(cacheMs)
        : DEFAULT_MEMORY_PROBE_CACHE_MS;
  }

  private sampleMemoryPressure(forceFresh = false): MemoryPressureLevel {
    const now = Date.now();
    if (
      !forceFresh &&
      this.memoryProbeCacheMs > 0 &&
      this.lastMemoryProbe !== null &&
      now - this.lastMemoryProbe.at < this.memoryProbeCacheMs
    ) {
      return this.lastMemoryProbe.level;
    }
    const totalBytes = (this.options.totalMemoryBytes ?? totalmem)();
    const { lowBytes, criticalBytes } = resolveMemoryHoldThresholds(
      this.options.env ?? process.env,
      totalBytes,
    );
    const availableBytes = (this.options.availableMemoryBytes ?? probeAvailableMemoryBytes)();
    const level: MemoryPressureLevel =
      availableBytes <= criticalBytes ? 'critical' : availableBytes <= lowBytes ? 'low' : 'ok';
    this.lastMemoryProbe = { at: now, level };
    return level;
  }

  private canAdmitNewSession(
    sessionId: string,
    pressure: MemoryPressureLevel,
  ): { readonly allowed: boolean; readonly reclaimWarmIdle: boolean } {
    if (this.hasActiveSlot(sessionId)) {
      return { allowed: true, reclaimWarmIdle: false };
    }
    const active = this.activeExecutionCount();
    if (this.maxConcurrentWorkers !== null && active >= this.maxConcurrentWorkers) {
      return { allowed: false, reclaimWarmIdle: true };
    }
    if (pressure === 'critical') {
      return { allowed: false, reclaimWarmIdle: true };
    }
    if (pressure === 'low') {
      // Under real memory pressure, shed warm-idle RAM first and prevent piling on
      // additional concurrent workers while at least one worker is already active.
      return { allowed: active === 0, reclaimWarmIdle: true };
    }
    return { allowed: true, reclaimWarmIdle: false };
  }

  private ensurePressurePollTimer(): void {
    if (this.pressurePollTimer !== null || this.queuedStarts.size === 0) return;
    this.pressurePollTimer = setInterval(() => {
      if (this.queuedStarts.size === 0) {
        this.stopPressurePollTimer();
        return;
      }
      this.drainQueue(true);
    }, this.pressurePollMs);
    this.pressurePollTimer.unref?.();
  }

  private stopPressurePollTimer(): void {
    if (this.pressurePollTimer === null) return;
    clearInterval(this.pressurePollTimer);
    this.pressurePollTimer = null;
  }

  private reclaimWarmIdleForBackpressure(): void {
    void this.reclaimIdleSessions()
      .then((reclaimed) => {
        if (reclaimed > 0) {
          this.lastMemoryProbe = null;
          this.drainQueue(true);
        }
      })
      .catch(() => {});
  }

  private hasActiveSlot(sessionId: string): boolean {
    if (!this.tails.has(sessionId)) return false;
    const held = [...(this.controls.get(sessionId)?.values() ?? [])];
    return held.length === 0 || held.some((control) => !control.warmIdle);
  }

  private activeExecutionCount(): number {
    let count = 0;
    for (const sessionId of this.tails.keys()) {
      if (this.hasActiveSlot(sessionId)) count += 1;
    }
    return count;
  }

  /** Sessions with a turn running or queued; a worker held warm for a follow-up is not in flight. */
  get inFlightCount(): number {
    const activeSessions = new Set<string>();
    for (const sessionId of this.tails.keys()) {
      if (this.hasActiveSlot(sessionId)) activeSessions.add(sessionId);
    }
    for (const queued of this.queuedStarts.values()) {
      activeSessions.add(queued.event.sessionId);
    }
    return activeSessions.size;
  }

  holdNewWork(): void {
    this.holdingNewWork = true;
  }

  releaseHeldWork(): void {
    this.holdingNewWork = false;
    const waiting = [...this.heldStarts.values()];
    this.heldStarts.clear();
    for (const event of waiting) this.enqueue(event);
    this.drainQueue();
  }

  heldSessions(): OarWorkerHeldSession[] {
    const held: OarWorkerHeldSession[] = [];
    for (const event of this.heldStarts.values()) {
      held.push({ sessionId: event.sessionId, runEpoch: event.runEpoch, phase: 'opening' });
    }
    for (const queued of this.queuedStarts.values()) {
      held.push({
        sessionId: queued.event.sessionId,
        runEpoch: queued.event.runEpoch,
        phase: 'queued',
      });
    }
    for (const [sessionId, epochs] of this.controls.entries()) {
      for (const [runEpoch] of epochs.entries()) {
        held.push({ sessionId, runEpoch, phase: 'active' });
      }
    }
    for (const [key, body] of this.pendingTerminals) {
      if (this.controls.get(body.sessionId)?.has(body.runEpoch)) continue;
      if (held.some((h) => this.epochKey(h.sessionId, h.runEpoch) === key)) continue;
      held.push({ sessionId: body.sessionId, runEpoch: body.runEpoch, phase: 'terminal_pending' });
    }
    return held;
  }

  get pendingTerminalCount(): number {
    return this.pendingTerminals.size;
  }

  async flushPendingTerminals(): Promise<void> {
    for (const [key, body] of [...this.pendingTerminals]) {
      try {
        await this.options.reportStatus(body);
        this.pendingTerminals.delete(key);
      } catch (error) {
        if (isOarSessionCloseRejection(error) || isTerminalOarAppendError(error)) {
          this.pendingTerminals.delete(key);
        } else {
          this.emitError(error, body.sessionId);
        }
      }
    }
  }

  private epochKey(sessionId: string, runEpoch: number): string {
    return `${sessionId}\0${runEpoch}`;
  }

  private removeQueued(key: string): QueuedStart | undefined {
    const queued = this.queuedStarts.get(key);
    if (queued === undefined) return undefined;
    this.queuedStarts.delete(key);
    if (queued.heartbeatTimer !== null) clearInterval(queued.heartbeatTimer);
    if (this.queuedStarts.size === 0) this.stopPressurePollTimer();
    return queued;
  }

  private clearQueuedStarts(): void {
    for (const queued of this.queuedStarts.values()) {
      if (queued.heartbeatTimer !== null) clearInterval(queued.heartbeatTimer);
    }
    this.queuedStarts.clear();
    this.stopPressurePollTimer();
  }

  private enqueueIntoBackpressureQueue(key: string, event: MachineOarWorkerEvent): void {
    let heartbeatInFlight = false;
    const heartbeatTimer = setInterval(() => {
      if (heartbeatInFlight || !this.queuedStarts.has(key)) return;
      heartbeatInFlight = true;
      void this.options
        .reportStatus({
          sessionId: event.sessionId,
          runEpoch: event.runEpoch,
          status: 'opening',
        })
        .catch((error: unknown) => {
          if (isOarSessionCloseRejection(error)) {
            this.removeQueued(key);
            this.abortedEpochs.add(key);
          }
        })
        .finally(() => {
          heartbeatInFlight = false;
        });
    }, this.queueHeartbeatMs);
    heartbeatTimer.unref?.();
    this.queuedStarts.set(key, { event, heartbeatTimer });
    this.ensurePressurePollTimer();
    this.reclaimWarmIdleForBackpressure();
  }

  private drainQueue(forceFreshMemoryProbe = false): void {
    if (!this.accepting || this.holdingNewWork || this.queuedStarts.size === 0) return;
    let pressure = this.sampleMemoryPressure(forceFreshMemoryProbe);
    while (this.queuedStarts.size > 0) {
      const nextEntry = this.queuedStarts.entries().next().value as
        | [string, QueuedStart]
        | undefined;
      if (nextEntry === undefined) break;
      const [key, queued] = nextEntry;
      if (this.abortedEpochs.has(key) || this.runningEpochs.has(key)) {
        this.removeQueued(key);
        continue;
      }
      const decision = this.canAdmitNewSession(queued.event.sessionId, pressure);
      if (!decision.allowed) {
        if (decision.reclaimWarmIdle) this.reclaimWarmIdleForBackpressure();
        break;
      }
      this.removeQueued(key);
      if (decision.reclaimWarmIdle) void this.reclaimIdleSessions();
      this.startEpoch(key, queued.event);
      pressure = this.sampleMemoryPressure(false);
    }
  }

  enqueue(event: MachineOarWorkerEvent): void {
    if (!this.accepting) throw new Error('the OAR worker dispatcher is disposed');
    const key = this.epochKey(event.sessionId, event.runEpoch);
    if (this.abortedEpochs.has(key) || this.runningEpochs.has(key) || this.queuedStarts.has(key)) {
      return;
    }
    if (this.holdingNewWork) {
      this.heldStarts.set(key, event);
      return;
    }
    const pressure = this.sampleMemoryPressure(false);
    const decision = this.canAdmitNewSession(event.sessionId, pressure);
    if (!decision.allowed) {
      this.enqueueIntoBackpressureQueue(key, event);
      return;
    }
    if (decision.reclaimWarmIdle) void this.reclaimIdleSessions();
    this.startEpoch(key, event);
  }

  private startEpoch(key: string, event: MachineOarWorkerEvent): void {
    this.runningEpochs.add(key);
    const queue = new OarWorkerInputQueue();
    const control = new DispatchWorkerControl((warm) => {
      if (warm && this.queuedStarts.size > 0) {
        this.lastMemoryProbe = null;
        this.reclaimWarmIdleForBackpressure();
        this.drainQueue(true);
      }
    });
    let epochQueues = this.inputQueues.get(event.sessionId);
    if (!epochQueues) {
      epochQueues = new Map();
      this.inputQueues.set(event.sessionId, epochQueues);
    }
    epochQueues.set(event.runEpoch, queue);
    // A newer epoch means the server went around the warm session (it was already settled
    // there): release the held one now instead of making the new epoch wait out its keepalive.
    for (const [epoch, held] of this.controls.get(event.sessionId) ?? []) {
      if (epoch < event.runEpoch && held.warmIdle) {
        void held.dispose().catch((error: unknown) => this.emitError(error, event.sessionId));
      }
    }
    let epochControls = this.controls.get(event.sessionId);
    if (!epochControls) {
      epochControls = new Map();
      this.controls.set(event.sessionId, epochControls);
    }
    epochControls.set(event.runEpoch, control);
    const prior = this.tails.get(event.sessionId) ?? Promise.resolve();
    const next = prior.then(() => this.execute(event, queue, control));
    this.tails.set(event.sessionId, next);
    void next.finally(() => {
      this.runningEpochs.delete(key);
      if (this.tails.get(event.sessionId) === next) this.tails.delete(event.sessionId);
      const liveEpochs = this.inputQueues.get(event.sessionId);
      if (liveEpochs?.get(event.runEpoch) === queue) {
        liveEpochs.delete(event.runEpoch);
        if (liveEpochs.size === 0) this.inputQueues.delete(event.sessionId);
      }
      const liveControls = this.controls.get(event.sessionId);
      if (liveControls?.get(event.runEpoch) === control) {
        liveControls.delete(event.runEpoch);
        if (liveControls.size === 0) this.controls.delete(event.sessionId);
      }
      queue.close();
      this.lastMemoryProbe = null;
      this.drainQueue(true);
    });
  }

  input(event: MachineOarWorkerInputEvent): void {
    const queue = this.inputQueues.get(event.sessionId)?.get(event.runEpoch);
    if (!queue) return;
    queue.push({
      text: event.text,
      ...(event.clientMessageId !== undefined ? { clientMessageId: event.clientMessageId } : {}),
      ...(event.interrupt === true ? { interrupt: true } : {}),
    });
  }

  abort(event: MachineOarWorkerAbortEvent): void {
    const key = this.epochKey(event.sessionId, event.runEpoch);
    this.heldStarts.delete(key);
    this.removeQueued(key);
    const control = this.controls.get(event.sessionId)?.get(event.runEpoch);
    if (!control) {
      // Remember abort for an epoch we do not hold yet (rule 7/8).
      this.abortedEpochs.add(key);
      return;
    }
    this.abortedEpochs.add(key);
    void control.abort().catch((error: unknown) => this.emitError(error, event.sessionId));
  }

  async control(event: MachineOarWorkerControlEvent): Promise<void> {
    const sendResult = async (body: MachineOarWorkerControlResultBody) => {
      await this.options.reportControlResult?.(event.sessionId, body).catch((error: unknown) => {
        this.emitError(error, event.sessionId);
      });
    };
    try {
      const { payload } = event;
      if (payload.action === 'sideQuestion') {
        if (event.runtime === 'acp') {
          await sendResult({
            requestId: event.requestId,
            runEpoch: event.runEpoch,
            ok: false,
            error: 'runtime acp does not support sideQuestion',
          });
          return;
        }
        const runtime = resolveOarHarnessRuntime(event.runtime ?? 'claude');
        const installation = runtime.installation ? await runtime.installation() : null;
        if (installation === null || installation.kind !== 'available') {
          await sendResult({
            requestId: event.requestId,
            runEpoch: event.runEpoch,
            ok: false,
            error: `runtime ${runtime.id} is not available for sideQuestion`,
          });
          return;
        }
        const res = await askSideQuestion(runtime, installation, {
          sessionId: event.runtimeSessionId ?? event.sessionId,
          cwd: event.cwd ?? process.cwd(),
          question: payload.question,
          ...(payload.model !== undefined ? { model: payload.model } : {}),
        });
        await sendResult({
          requestId: event.requestId,
          runEpoch: event.runEpoch,
          ok: res.kind === 'ok',
          result: res,
          ...(res.kind === 'failed' ? { error: res.reason } : {}),
        });
        return;
      }
      const ctrl = this.controls.get(event.sessionId)?.get(event.runEpoch);
      if (!ctrl) {
        await sendResult({
          requestId: event.requestId,
          runEpoch: event.runEpoch,
          ok: false,
          error: 'worker session is not active on this runner',
        });
        return;
      }
      if (payload.action === 'contextBreakdown') {
        const res = await ctrl.contextBreakdown();
        await sendResult({
          requestId: event.requestId,
          runEpoch: event.runEpoch,
          ok: res !== null,
          result: res,
          ...(res === null ? { error: 'contextBreakdown is not supported by this session' } : {}),
        });
        return;
      }
      if (payload.action === 'setModel') {
        const res = await ctrl.setModel(payload.model);
        await sendResult({
          requestId: event.requestId,
          runEpoch: event.runEpoch,
          ok: res.kind === 'accepted',
          result: res,
          ...(res.kind === 'rejected' ? { error: res.reason } : {}),
        });
        return;
      }
      if (payload.action === 'answer_approval') {
        const res = await ctrl.answerApproval(payload.requestId, payload.decision);
        await sendResult({
          requestId: event.requestId,
          runEpoch: event.runEpoch,
          ok: res.kind === 'accepted',
          result: res,
          ...(res.kind === 'rejected' ? { error: res.reason } : {}),
        });
        return;
      }
      if (payload.action === 'configure') {
        const res = await ctrl.configure({
          ...(payload.model !== undefined ? { model: payload.model } : {}),
          ...(payload.effort !== undefined ? { effort: payload.effort } : {}),
        });
        await sendResult({
          requestId: event.requestId,
          runEpoch: event.runEpoch,
          ok: res.kind === 'accepted',
          result: res,
          ...(res.kind === 'rejected' ? { error: res.reason } : {}),
        });
        return;
      }
      if (payload.action === 'setEffort') {
        const res = await ctrl.setEffort(payload.effort);
        await sendResult({
          requestId: event.requestId,
          runEpoch: event.runEpoch,
          ok: res.kind === 'accepted',
          result: res,
          ...(res.kind === 'rejected' ? { error: res.reason } : {}),
        });
        return;
      }
    } catch (error) {
      await sendResult({
        requestId: event.requestId,
        runEpoch: event.runEpoch,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  stopTask(event: MachineOarWorkerStopTaskEvent): void {
    const control = this.controls.get(event.sessionId)?.get(event.runEpoch);
    if (!control) return;
    void control
      .stopTask(event.taskId)
      .catch((error: unknown) => this.emitError(error, event.sessionId));
  }

  private emitError(error: unknown, sessionId: string): void {
    try {
      this.options.onError?.(error, sessionId);
    } catch (handlerError) {
      console.warn(
        `[cairn-daemon] worker-stream-dispatcher: onError handler threw for session ${sessionId}: ${handlerError instanceof Error ? handlerError.message : String(handlerError)}`,
      );
    }
  }

  private async execute(
    event: MachineOarWorkerEvent,
    inputs: OarWorkerInputQueue,
    control: OarWorkerControl,
  ): Promise<void> {
    let terminalAttempted: MachineOarSessionStatusBody | undefined;
    let terminalReported = false;
    const noteClosed = (error: unknown): boolean => {
      if (!isOarSessionCloseRejection(error)) return false;
      if (!control.closed) void control.stopClosed();
      return true;
    };
    const reportStatus = async (input: MachineOarSessionStatusBody): Promise<unknown> => {
      if (isTerminalStatus(input.status)) terminalAttempted = input;
      try {
        const result = await this.options.reportStatus(input);
        if (isTerminalStatus(input.status)) terminalReported = true;
        return result;
      } catch (error) {
        if (isTerminalStatus(input.status) && isOarSessionCloseRejection(error)) {
          // The server already closed this epoch; the terminal report counts as delivered.
          control.noteClosed();
          terminalReported = true;
          return undefined;
        }
        noteClosed(error);
        throw error;
      }
    };
    let nextOarSeq = 0;
    let appendedErrorRecord = false;
    const append = async (input: StreamAppendRequest): Promise<StreamAppendResponse> => {
      try {
        const res = await this.options.append(input);
        for (const rec of input.records) {
          if (rec.oarSeq >= nextOarSeq) nextOarSeq = rec.oarSeq + 1;
          if (rec.kind === 'error') appendedErrorRecord = true;
        }
        return res;
      } catch (error) {
        noteClosed(error);
        throw error;
      }
    };
    const runner = this.options.runSession ?? runOarWorkerSession;
    let result: OarWorkerRunResult | undefined;
    let failure: unknown;
    try {
      result = await runner(event, {
        ...(this.options.adapter ?? {}),
        append,
        reportStatus,
        inputs,
        control,
      });
    } catch (error) {
      failure = error;
    }
    if (failure !== undefined) noteClosed(failure);
    const closed = control.closed;
    if ((failure !== undefined || result?.status === 'failed') && !terminalReported && !closed) {
      if (!appendedErrorRecord) {
        const reason =
          failure instanceof Error
            ? failure.message
            : typeof failure === 'string' && failure.trim() !== ''
              ? failure
              : (result?.error ?? 'OAR worker session failed');
        try {
          await append({
            sessionId: event.sessionId,
            runEpoch: event.runEpoch,
            records: [
              {
                oarSeq: nextOarSeq,
                at: Date.now(),
                kind: 'error',
                payload: {
                  code: 'runtime_exited',
                  event: 'worker_failed',
                  outcome: 'failed',
                  failure: 'runtime_exited',
                  reason,
                  message: reason,
                  ...(failure instanceof Error && failure.stack
                    ? { detail: failure.stack.slice(0, 2000) }
                    : {}),
                  ...(event.model ? { model: event.model } : {}),
                },
              },
            ],
          });
        } catch {
          // Best-effort attribution before terminal status; do not mask the terminal report.
        }
      }
      const terminal = terminalAttempted ?? {
        sessionId: event.sessionId,
        status: 'failed' as const,
        runEpoch: event.runEpoch,
      };
      try {
        await reportStatus(terminal);
      } catch (error) {
        this.emitError(error, event.sessionId);
      }
    }
    if (terminalAttempted !== undefined && !terminalReported && !control.closed) {
      this.pendingTerminals.set(this.epochKey(event.sessionId, event.runEpoch), terminalAttempted);
    }
    if (closed) return;
    if (failure !== undefined) {
      this.emitError(failure, event.sessionId);
    } else if (result?.status === 'failed') {
      this.emitError(new Error(result.error ?? 'OAR worker session failed'), event.sessionId);
    }
  }

  async reclaimIdleSessions(options?: {
    readonly maxIdleMs?: number;
    readonly now?: number;
  }): Promise<number> {
    const now = options?.now ?? Date.now();
    const maxIdleMs = options?.maxIdleMs;
    const pending: Promise<void>[] = [];
    let reclaimed = 0;
    for (const [sessionId, epochControls] of this.controls) {
      for (const control of epochControls.values()) {
        if (!control.warmIdle) continue;
        if (maxIdleMs !== undefined) {
          const idleSince = control.warmIdleSince ?? now;
          if (now - idleSince < maxIdleMs) continue;
        }
        reclaimed += 1;
        pending.push(control.dispose().catch((error: unknown) => this.emitError(error, sessionId)));
      }
    }
    if (pending.length > 0) await Promise.allSettled(pending);
    return reclaimed;
  }

  dispose(event: MachineOarWorkerDisposeEvent): void;
  dispose(options?: { readonly force?: boolean }): Promise<void>;
  dispose(
    eventOrOptions?: MachineOarWorkerDisposeEvent | { readonly force?: boolean },
  ): void | Promise<void> {
    if (eventOrOptions !== undefined && 'sessionId' in eventOrOptions) {
      const key = this.epochKey(eventOrOptions.sessionId, eventOrOptions.runEpoch);
      this.heldStarts.delete(key);
      this.removeQueued(key);
      const control = this.controls.get(eventOrOptions.sessionId)?.get(eventOrOptions.runEpoch);
      if (!control) return;
      void control
        .dispose()
        .catch((error: unknown) => this.emitError(error, eventOrOptions.sessionId));
      return;
    }
    const force = eventOrOptions?.force === true;
    this.accepting = false;
    this.heldStarts.clear();
    this.clearQueuedStarts();
    // Shutdown and self-update drain running turns but never wait out a warm keepalive: a finished
    // turn settles instead of being held, and a worker already warm is released now.
    for (const [sessionId, epochControls] of this.controls) {
      for (const control of epochControls.values()) {
        control.forbidWarm();
        if (force || control.warmIdle) {
          void control.dispose().catch((error: unknown) => this.emitError(error, sessionId));
        }
      }
    }
    return Promise.allSettled([...new Set(this.tails.values())]).then(() => {});
  }
}
