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
  private readonly messageStates = new Map<string, 'queued' | 'delivering' | 'delivered'>();
  private closed = false;

  push(input: OarWorkerInput): void {
    if (this.closed) return;
    const msgId =
      input.clientMessageId !== undefined && input.clientMessageId !== ''
        ? input.clientMessageId
        : undefined;
    if (msgId !== undefined && this.messageStates.has(msgId)) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      if (msgId !== undefined) this.messageStates.set(msgId, 'delivering');
      waiter(input);
    } else {
      if (msgId !== undefined) this.messageStates.set(msgId, 'queued');
      this.items.push(input);
    }
  }

  next(): Promise<OarWorkerInput | null> {
    const item = this.items.shift();
    if (item !== undefined) {
      if (item.clientMessageId !== undefined && item.clientMessageId !== '') {
        this.messageStates.set(item.clientMessageId, 'delivering');
      }
      return Promise.resolve(item);
    }
    if (this.closed) return Promise.resolve(null);
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  canAccept(clientMessageId?: string): boolean {
    if (this.closed) return false;
    return !(
      clientMessageId !== undefined &&
      clientMessageId !== '' &&
      this.messageStates.has(clientMessageId)
    );
  }

  hasPending(): boolean {
    return this.items.length > 0;
  }

  markDelivered(clientMessageId: string): void {
    if (clientMessageId === '' || !this.messageStates.has(clientMessageId)) return;
    this.messageStates.set(clientMessageId, 'delivered');
  }

  releaseRejected(clientMessageId: string): void {
    if (clientMessageId === '') return;
    this.messageStates.delete(clientMessageId);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.items.length = 0;
    this.messageStates.clear();
    for (const waiter of this.waiters.splice(0)) waiter(null);
  }
}

export interface OarWorkerHeldSession {
  sessionId: string;
  runEpoch: number;
  phase: string;
  terminal?: boolean;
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

  constructor(private readonly options: OarWorkerDispatcherOptions) {}

  /** Sessions with a turn running or queued; a worker held warm for a follow-up is not in flight. */
  get inFlightCount(): number {
    let count = 0;
    for (const sessionId of this.tails.keys()) {
      const held = [...(this.controls.get(sessionId)?.values() ?? [])];
      if (held.length === 0 || held.some((control) => !control.warmIdle)) count += 1;
    }
    return count;
  }

  holdNewWork(): void {
    this.holdingNewWork = true;
  }

  releaseHeldWork(): void {
    this.holdingNewWork = false;
    const waiting = [...this.heldStarts.values()];
    this.heldStarts.clear();
    for (const event of waiting) this.enqueue(event);
  }

  heldSessions(): OarWorkerHeldSession[] {
    const held: OarWorkerHeldSession[] = [];
    for (const event of this.heldStarts.values()) {
      held.push({ sessionId: event.sessionId, runEpoch: event.runEpoch, phase: 'opening' });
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

  enqueue(event: MachineOarWorkerEvent): void {
    if (!this.accepting) throw new Error('the OAR worker dispatcher is disposed');
    const key = this.epochKey(event.sessionId, event.runEpoch);
    if (this.abortedEpochs.has(key) || this.runningEpochs.has(key)) return;
    if (this.holdingNewWork) {
      this.heldStarts.set(key, event);
      return;
    }
    this.runningEpochs.add(key);
    const queue = new OarWorkerInputQueue();
    const control = new OarWorkerControl();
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
      control.settleUnattached();
      queue.close();
    });
  }

  input(event: MachineOarWorkerInputEvent): void {
    const queue = this.inputQueues.get(event.sessionId)?.get(event.runEpoch);
    if (!queue?.canAccept(event.clientMessageId)) return;
    this.controls.get(event.sessionId)?.get(event.runEpoch)?.noteInputActivity();
    queue.push({
      text: event.text,
      ...(event.clientMessageId !== undefined ? { clientMessageId: event.clientMessageId } : {}),
      ...(event.interrupt === true ? { interrupt: true } : {}),
      ...(event.origin !== undefined ? { origin: event.origin } : {}),
    });
  }

  abort(event: MachineOarWorkerAbortEvent): void {
    const key = this.epochKey(event.sessionId, event.runEpoch);
    this.heldStarts.delete(key);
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
    if (control.terminalState !== undefined || control.closed) {
      control.settleUnattached();
      return;
    }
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
    readonly includeProtected?: boolean;
  }): Promise<number> {
    const now = options?.now ?? Date.now();
    const maxIdleMs = options?.maxIdleMs;
    const includeProtected = options?.includeProtected === true;
    const pending: Promise<void>[] = [];
    let reclaimed = 0;
    for (const [sessionId, epochControls] of this.controls) {
      for (const [runEpoch, control] of epochControls) {
        if (!control.warmIdle) continue;
        if (control.hasPendingInput) continue;
        if (this.inputQueues.get(sessionId)?.get(runEpoch)?.hasPending() === true) continue;
        if (!includeProtected && control.warmRetention === 'preserve') continue;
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
      this.abortedEpochs.add(key);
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
