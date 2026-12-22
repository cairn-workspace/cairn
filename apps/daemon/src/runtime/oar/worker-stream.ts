import {
  isOarSessionCloseRejection,
  isTerminalOarAppendError,
} from '@cairn/oar-runtime/record-pump';
import type {
  ComputerCall,
  ComputerScreenRequest,
  MachineComputerFramesBody,
  MachineComputerFramesResponse,
  MachineOarSessionStatusBody,
  MachineOarWorkerAbortEvent,
  MachineOarWorkerControlEvent,
  MachineOarWorkerControlResultBody,
  MachineOarWorkerDisposeEvent,
  MachineOarWorkerEvent,
  MachineOarWorkerInputEvent,
  MachineOarWorkerStopTaskEvent,
  MachineStreamEvent,
  MachineToolCallEvent,
  StreamAppendRequest,
  StreamAppendResponse,
} from '@cairn/shared';
import { computerCallSchema, sleep as defaultSleep } from '@cairn/shared';

async function rejectComputerCall(
  client: {
    computerFrames?: (
      callId: string,
      body: MachineComputerFramesBody,
    ) => Promise<MachineComputerFramesResponse>;
  },
  call: ComputerCall,
): Promise<void> {
  await client.computerFrames?.(call.callId, {
    frames: [
      {
        kind: 'error',
        seq: 1,
        message: 'this runner has no computer provider enabled',
        delivery: 'not_delivered',
      },
    ],
  });
}

import { askSideQuestion, resolveOarHarnessRuntime } from '@cairn/oar-runtime';
import {
  abortActiveHelperBySessionId,
  activeHelperHeldSessions,
  flushActiveHelperTerminals,
} from './helper-crew.js';
import {
  type OarWorkerAdapterOptions,
  OarWorkerControl,
  type OarWorkerRunInput,
  type OarWorkerRunResult,
  runOarWorkerSession,
} from './worker-adapter.js';

const DEFAULT_STREAM_BACKOFF_MS = 1_000;
const DEFAULT_STREAM_BACKOFF_CAP_MS = 30_000;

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

/**
 * Normalize a legacy `{ type: 'computer' }` machine frame before it reaches the OAR runner's
 * computer receiver. Unknown fields are stripped and malformed calls are reported instead of
 * being silently dropped, so a bad frame cannot leave the server waiting for frames forever.
 */
export function normalizeOarComputerCall(call: ComputerCall): ComputerCall | null {
  const parsed = computerCallSchema.safeParse(call);
  return parsed.success ? parsed.data : null;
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
    held.push(...activeHelperHeldSessions());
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
    await flushActiveHelperTerminals();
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
      queue.close();
    });
  }

  input(event: MachineOarWorkerInputEvent): void {
    const queue = this.inputQueues.get(event.sessionId)?.get(event.runEpoch);
    if (!queue) return;
    queue.push({
      text: event.text,
      ...(event.clientMessageId !== undefined ? { clientMessageId: event.clientMessageId } : {}),
    });
  }

  abort(event: MachineOarWorkerAbortEvent): void {
    const key = this.epochKey(event.sessionId, event.runEpoch);
    this.heldStarts.delete(key);
    const control = this.controls.get(event.sessionId)?.get(event.runEpoch);
    if (!control) {
      void abortActiveHelperBySessionId(event.sessionId).catch((error: unknown) =>
        this.emitError(error, event.sessionId),
      );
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
    } catch {}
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

  dispose(event: MachineOarWorkerDisposeEvent): void;
  dispose(): Promise<void>;
  dispose(event?: MachineOarWorkerDisposeEvent): void | Promise<void> {
    if (event !== undefined) {
      this.heldStarts.delete(this.epochKey(event.sessionId, event.runEpoch));
      const control = this.controls.get(event.sessionId)?.get(event.runEpoch);
      if (!control) return;
      void control.dispose().catch((error: unknown) => this.emitError(error, event.sessionId));
      return;
    }
    this.accepting = false;
    this.heldStarts.clear();
    // Shutdown and self-update drain running turns but never wait out a warm keepalive: a finished
    // turn settles instead of being held, and a worker already warm is released now.
    for (const [sessionId, epochControls] of this.controls) {
      for (const control of epochControls.values()) {
        control.forbidWarm();
        if (control.warmIdle) {
          void control.dispose().catch((error: unknown) => this.emitError(error, sessionId));
        }
      }
    }
    return Promise.allSettled([...new Set(this.tails.values())]).then(() => {});
  }
}

export type MachineAccountSyncStreamEvent = Extract<
  MachineStreamEvent,
  { type: `machine.account.sync.${string}` }
>;

export interface OarWorkerComputerReceiver {
  dispatch(call: ComputerCall): Promise<void> | void;
}

export interface OarWorkerStreamEventHandlerOptions {
  readonly dispatcher: Pick<
    OarWorkerSessionDispatcher,
    'enqueue' | 'input' | 'abort' | 'dispose' | 'stopTask'
  > &
    Partial<Pick<OarWorkerSessionDispatcher, 'control'>>;
  readonly onHello?: (connectionId: string) => void;
  readonly onComputerScreen?: (channel: ComputerScreenRequest) => void | Promise<void>;
  readonly onComputerClipboard?: (
    event: Extract<MachineStreamEvent, { type: 'computer.clipboard' }>,
  ) => void | Promise<void>;
  readonly onBrowserAction?: (
    event: Extract<MachineStreamEvent, { type: 'browser.action' }>,
  ) => void | Promise<void>;
  readonly onMachineTool?: (event: MachineToolCallEvent) => void | Promise<void>;
  readonly onWorkspaceFileRead?: (
    event: Extract<MachineStreamEvent, { type: 'workspace.file.read' }>,
  ) => void | Promise<void>;
  readonly onWorkspaceFileRaw?: (
    event: Extract<MachineStreamEvent, { type: 'workspace.file.raw' }>,
  ) => void | Promise<void>;
  readonly onWorkspaceTestMerge?: (
    event: Extract<MachineStreamEvent, { type: 'workspace.test_merge' }>,
  ) => void | Promise<void>;
  readonly onAccountLoginStart?: (
    event: Extract<MachineStreamEvent, { type: 'machine.account.login.start' }>,
  ) => void | Promise<void>;
  readonly onAccountLoginCode?: (
    event: Extract<MachineStreamEvent, { type: 'machine.account.login.code' }>,
  ) => void | Promise<void>;
  readonly onAccountLoginCancel?: (
    event: Extract<MachineStreamEvent, { type: 'machine.account.login.cancel' }>,
  ) => void | Promise<void>;
  readonly onRuntimeUpdate?: (
    event: Extract<MachineStreamEvent, { type: 'runtime.update' }>,
  ) => void | Promise<void>;
  readonly onRuntimeCheckUpdates?: (
    event: Extract<MachineStreamEvent, { type: 'runtime.check-updates' }>,
  ) => void | Promise<void>;
  readonly onCleanBrokenSymlinks?: (
    event: Extract<MachineStreamEvent, { type: 'machine.sync.clean_broken_symlinks' }>,
  ) => void | Promise<void>;
  readonly onRuntimeReconcile?: (
    event: Extract<MachineStreamEvent, { type: 'runtime.reconcile' }>,
  ) => void | Promise<void>;
  readonly onAcpAgentAdd?: (
    event: Extract<MachineStreamEvent, { type: 'acp.agent.add' }>,
  ) => void | Promise<void>;
  readonly onAcpAgentRemove?: (
    event: Extract<MachineStreamEvent, { type: 'acp.agent.remove' }>,
  ) => void | Promise<void>;
  readonly onDesktopInstall?: (
    event: Extract<MachineStreamEvent, { type: 'machine.desktop.install' }>,
  ) => void | Promise<void>;
  readonly onDesktopPermissionSettings?: (
    event: Extract<MachineStreamEvent, { type: 'machine.desktop.permission_settings' }>,
  ) => void | Promise<void>;
  readonly onDesktopStartDriver?: (
    event: Extract<MachineStreamEvent, { type: 'machine.desktop.start_driver' }>,
  ) => void | Promise<void>;
  readonly onPtyOpen?: (
    event: Extract<MachineStreamEvent, { type: 'machine.pty.open' }>,
  ) => void | Promise<void>;
  readonly onPtyClose?: (
    event: Extract<MachineStreamEvent, { type: 'machine.pty.close' }>,
  ) => void | Promise<void>;
  readonly onWorkerInput?: (
    event: Extract<MachineStreamEvent, { type: 'oar.worker.input' }>,
  ) => void | Promise<void>;
  readonly onModelCheck?: (
    event: Extract<MachineStreamEvent, { type: 'machine.model.check' }>,
  ) => void | Promise<void>;
  readonly onAccountSetActive?: (
    event: Extract<MachineStreamEvent, { type: 'machine.account.set_active' }>,
  ) => void | Promise<void>;
  readonly onAccountPatch?: (
    event: Extract<MachineStreamEvent, { type: 'machine.account.patch' }>,
  ) => void | Promise<void>;
  readonly onAccountOrder?: (
    event: Extract<MachineStreamEvent, { type: 'machine.account.order' }>,
  ) => void | Promise<void>;
  readonly onAccountDelete?: (
    event: Extract<MachineStreamEvent, { type: 'machine.account.delete' }>,
  ) => void | Promise<void>;
  readonly onAccountsRefresh?: () => void;
  readonly onAccountSync?: (event: MachineAccountSyncStreamEvent) => void | Promise<void>;
  readonly onWake?: () => void;
  readonly onShutdown?: () => void;
  /** Receives normalized computer calls; malformed calls are reported through `onError`. */
  readonly computer?: OarWorkerComputerReceiver;
  readonly onError?: (error: unknown) => void;
}

export function createOarWorkerStreamEventHandler(
  options: OarWorkerStreamEventHandlerOptions,
): (event: MachineStreamEvent) => void {
  const runAsync = (fn: (() => void | Promise<void>) | undefined): void => {
    if (fn === undefined) return;
    try {
      void Promise.resolve(fn()).catch((error: unknown) => options.onError?.(error));
    } catch (error) {
      options.onError?.(error);
    }
  };
  return (event) => {
    switch (event.type) {
      case 'hello':
        options.onHello?.(event.connectionId);
        return;
      case 'wake':
        options.onWake?.();
        return;
      case 'shutdown':
        options.onShutdown?.();
        return;
      case 'computer': {
        const call = normalizeOarComputerCall(event.call);
        if (call === null) {
          options.onError?.(new Error('malformed OAR computer event'));
          return;
        }
        runAsync(() => options.computer?.dispatch(call));
        return;
      }
      case 'computer.screen':
        runAsync(() => options.onComputerScreen?.(event.channel));
        return;
      case 'computer.clipboard':
        runAsync(() => options.onComputerClipboard?.(event));
        return;
      case 'browser.action':
        runAsync(() => options.onBrowserAction?.(event));
        return;
      case 'machine.tool':
        runAsync(() => options.onMachineTool?.(event));
        return;
      case 'workspace.file.read':
        runAsync(() => options.onWorkspaceFileRead?.(event));
        return;
      case 'workspace.file.raw':
        runAsync(() => options.onWorkspaceFileRaw?.(event));
        return;
      case 'workspace.test_merge':
        runAsync(() => options.onWorkspaceTestMerge?.(event));
        return;
      case 'machine.account.login.start':
        runAsync(() => options.onAccountLoginStart?.(event));
        return;
      case 'machine.account.login.code':
        runAsync(() => options.onAccountLoginCode?.(event));
        return;
      case 'machine.account.login.cancel':
        runAsync(() => options.onAccountLoginCancel?.(event));
        return;
      case 'runtime.update':
        runAsync(() => options.onRuntimeUpdate?.(event));
        return;
      case 'runtime.check-updates':
        runAsync(() => options.onRuntimeCheckUpdates?.(event));
        return;
      case 'runtime.reconcile':
        runAsync(() => options.onRuntimeReconcile?.(event));
        return;
      case 'machine.sync.clean_broken_symlinks':
        runAsync(() => options.onCleanBrokenSymlinks?.(event));
        return;
      case 'acp.agent.add':
        runAsync(() => options.onAcpAgentAdd?.(event));
        return;
      case 'acp.agent.remove':
        runAsync(() => options.onAcpAgentRemove?.(event));
        return;
      case 'machine.desktop.install':
        runAsync(() => options.onDesktopInstall?.(event));
        return;
      case 'machine.desktop.permission_settings':
        runAsync(() => options.onDesktopPermissionSettings?.(event));
        return;
      case 'machine.desktop.start_driver':
        runAsync(() => options.onDesktopStartDriver?.(event));
        return;
      case 'machine.pty.open':
        runAsync(() => options.onPtyOpen?.(event));
        return;
      case 'machine.pty.close':
        runAsync(() => options.onPtyClose?.(event));
        return;
      case 'machine.model.check':
        runAsync(() => options.onModelCheck?.(event));
        return;
      case 'machine.account.set_active':
        runAsync(() => options.onAccountSetActive?.(event));
        return;
      case 'machine.account.patch':
        runAsync(() => options.onAccountPatch?.(event));
        return;
      case 'machine.account.order':
        runAsync(() => options.onAccountOrder?.(event));
        return;
      case 'machine.account.delete':
        runAsync(() => options.onAccountDelete?.(event));
        return;
      case 'machine.accounts.refresh':
        runAsync(() => options.onAccountsRefresh?.());
        return;
      case 'machine.account.sync.prepare':
      case 'machine.account.sync.export':
      case 'machine.account.sync.import':
      case 'machine.account.sync.authorize.start':
      case 'machine.account.sync.authorize.code':
      case 'machine.account.sync.authorize.cancel':
        runAsync(() => options.onAccountSync?.(event));
        return;
      case 'oar.worker':
        options.dispatcher.enqueue(event);
        return;
      case 'oar.worker.input':
        runAsync(() => options.onWorkerInput?.(event));
        options.dispatcher.input(event);
        return;
      case 'oar.worker.abort':
        options.dispatcher.abort(event);
        return;
      case 'oar.worker.dispose':
        options.dispatcher.dispose(event);
        return;
      case 'oar.worker.stopTask':
        options.dispatcher.stopTask(event);
        return;
      case 'oar.worker.control':
        runAsync(() => options.dispatcher.control?.(event));
        return;
      default: {
        const _exhaustive: never = event;
        void _exhaustive;
      }
    }
  };
}

export interface OarWorkerMachineStreamClient {
  stream(
    signal: AbortSignal,
    onEvent: (event: MachineStreamEvent) => void,
    onConnected?: () => void,
  ): Promise<void>;
  appendOarSessionRecords(
    sessionId: string,
    body: StreamAppendRequest,
  ): Promise<StreamAppendResponse>;
  reportOarSessionStatus(sessionId: string, body: MachineOarSessionStatusBody): Promise<unknown>;
  reportOarWorkerControlResult?(
    sessionId: string,
    body: MachineOarWorkerControlResultBody,
  ): Promise<unknown>;
  /** Present on the authenticated MachineClient; used to answer computer calls honestly. */
  readonly computerFrames?: (
    callId: string,
    body: MachineComputerFramesBody,
    signal?: AbortSignal,
  ) => Promise<MachineComputerFramesResponse>;
}

export interface OarWorkerMachineStreamOptions {
  readonly client: OarWorkerMachineStreamClient;
  readonly signal: AbortSignal;
  readonly runSession?: OarWorkerSessionRunner;
  readonly adapter?: Omit<OarWorkerAdapterOptions, 'append' | 'reportStatus'>;
  readonly onError?: (error: unknown, sessionId: string) => void;
  readonly onHello?: (connectionId: string) => void;
  readonly onComputerScreen?: (channel: ComputerScreenRequest) => void | Promise<void>;
  readonly onComputerClipboard?: (
    event: Extract<MachineStreamEvent, { type: 'computer.clipboard' }>,
  ) => void | Promise<void>;
  readonly onBrowserAction?: (
    event: Extract<MachineStreamEvent, { type: 'browser.action' }>,
  ) => void | Promise<void>;
  readonly onMachineTool?: (event: MachineToolCallEvent) => void | Promise<void>;
  readonly onWorkspaceFileRead?: (
    event: Extract<MachineStreamEvent, { type: 'workspace.file.read' }>,
  ) => void | Promise<void>;
  readonly onWorkspaceFileRaw?: (
    event: Extract<MachineStreamEvent, { type: 'workspace.file.raw' }>,
  ) => void | Promise<void>;
  readonly onWorkspaceTestMerge?: (
    event: Extract<MachineStreamEvent, { type: 'workspace.test_merge' }>,
  ) => void | Promise<void>;
  readonly onAccountLoginStart?: (
    event: Extract<MachineStreamEvent, { type: 'machine.account.login.start' }>,
  ) => void | Promise<void>;
  readonly onAccountLoginCode?: (
    event: Extract<MachineStreamEvent, { type: 'machine.account.login.code' }>,
  ) => void | Promise<void>;
  readonly onAccountLoginCancel?: (
    event: Extract<MachineStreamEvent, { type: 'machine.account.login.cancel' }>,
  ) => void | Promise<void>;
  readonly onRuntimeUpdate?: (
    event: Extract<MachineStreamEvent, { type: 'runtime.update' }>,
  ) => void | Promise<void>;
  readonly onRuntimeCheckUpdates?: (
    event: Extract<MachineStreamEvent, { type: 'runtime.check-updates' }>,
  ) => void | Promise<void>;
  readonly onCleanBrokenSymlinks?: (
    event: Extract<MachineStreamEvent, { type: 'machine.sync.clean_broken_symlinks' }>,
  ) => void | Promise<void>;
  readonly onRuntimeReconcile?: (
    event: Extract<MachineStreamEvent, { type: 'runtime.reconcile' }>,
  ) => void | Promise<void>;
  readonly onAcpAgentAdd?: (
    event: Extract<MachineStreamEvent, { type: 'acp.agent.add' }>,
  ) => void | Promise<void>;
  readonly onAcpAgentRemove?: (
    event: Extract<MachineStreamEvent, { type: 'acp.agent.remove' }>,
  ) => void | Promise<void>;
  readonly onDesktopInstall?: (
    event: Extract<MachineStreamEvent, { type: 'machine.desktop.install' }>,
  ) => void | Promise<void>;
  readonly onDesktopPermissionSettings?: (
    event: Extract<MachineStreamEvent, { type: 'machine.desktop.permission_settings' }>,
  ) => void | Promise<void>;
  readonly onDesktopStartDriver?: (
    event: Extract<MachineStreamEvent, { type: 'machine.desktop.start_driver' }>,
  ) => void | Promise<void>;
  readonly onPtyOpen?: (
    event: Extract<MachineStreamEvent, { type: 'machine.pty.open' }>,
  ) => void | Promise<void>;
  readonly onPtyClose?: (
    event: Extract<MachineStreamEvent, { type: 'machine.pty.close' }>,
  ) => void | Promise<void>;
  readonly onWorkerInput?: (
    event: Extract<MachineStreamEvent, { type: 'oar.worker.input' }>,
  ) => void | Promise<void>;
  readonly onModelCheck?: (
    event: Extract<MachineStreamEvent, { type: 'machine.model.check' }>,
  ) => void | Promise<void>;
  readonly onAccountSetActive?: (
    event: Extract<MachineStreamEvent, { type: 'machine.account.set_active' }>,
  ) => void | Promise<void>;
  readonly onAccountPatch?: (
    event: Extract<MachineStreamEvent, { type: 'machine.account.patch' }>,
  ) => void | Promise<void>;
  readonly onAccountOrder?: (
    event: Extract<MachineStreamEvent, { type: 'machine.account.order' }>,
  ) => void | Promise<void>;
  readonly onAccountDelete?: (
    event: Extract<MachineStreamEvent, { type: 'machine.account.delete' }>,
  ) => void | Promise<void>;
  readonly onAccountsRefresh?: () => void;
  readonly onAccountSync?: (event: MachineAccountSyncStreamEvent) => void | Promise<void>;
  readonly onWake?: () => void;
  readonly onShutdown?: () => void;
  readonly onConnected?: () => void;
  readonly onDisconnected?: () => void;
  /** Computer-call receiver; defaults to an immediate not-delivered answer so calls never hang. */
  readonly computer?: OarWorkerComputerReceiver;
  readonly log?: (line: string) => void;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly initialBackoffMs?: number;
  readonly maxBackoffMs?: number;
}

export interface OarWorkerMachineStreamHandle {
  readonly dispatcher: OarWorkerSessionDispatcher;
  readonly done: Promise<void>;
  dispose(): Promise<void>;
}

async function interruptibleSleep(
  ms: number,
  signal: AbortSignal,
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  if (signal.aborted) return;
  await Promise.race([
    sleep(ms),
    new Promise<void>((resolve) => {
      if (signal.aborted) resolve();
      else signal.addEventListener('abort', () => resolve(), { once: true });
    }),
  ]);
}

async function runReconnectingStream(options: {
  readonly client: Pick<OarWorkerMachineStreamClient, 'stream'>;
  readonly signal: AbortSignal;
  readonly onEvent: (event: MachineStreamEvent) => void;
  readonly onConnected?: () => void;
  readonly onDisconnected?: () => void;
  readonly log?: (line: string) => void;
  readonly sleep: (ms: number) => Promise<void>;
  readonly initialBackoffMs: number;
  readonly maxBackoffMs: number;
}): Promise<void> {
  let backoff = options.initialBackoffMs;
  let reportedDown = false;
  while (!options.signal.aborted) {
    try {
      await options.client.stream(
        options.signal,
        (event) => options.onEvent(event),
        () => {
          backoff = options.initialBackoffMs;
          if (reportedDown) options.log?.('push channel connected');
          reportedDown = false;
          options.onConnected?.();
        },
      );
    } catch (error) {
      if (!reportedDown && !options.signal.aborted) {
        reportedDown = true;
        options.log?.(
          `push channel down: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    } finally {
      options.onDisconnected?.();
    }
    if (options.signal.aborted) return;
    await interruptibleSleep(backoff, options.signal, options.sleep);
    backoff = Math.min(backoff * 2, options.maxBackoffMs);
  }
}

export function startOarWorkerMachineStream(
  options: OarWorkerMachineStreamOptions,
): OarWorkerMachineStreamHandle {
  const dispatcher = new OarWorkerSessionDispatcher({
    append: (input) => options.client.appendOarSessionRecords(input.sessionId, input),
    reportStatus: (input) => options.client.reportOarSessionStatus(input.sessionId, input),
    ...(options.client.reportOarWorkerControlResult !== undefined
      ? {
          reportControlResult: (sessionId, body) =>
            options.client.reportOarWorkerControlResult?.(sessionId, body) ?? Promise.resolve(),
        }
      : {}),
    ...(options.runSession !== undefined ? { runSession: options.runSession } : {}),
    ...(options.adapter !== undefined ? { adapter: options.adapter } : {}),
    ...(options.onError !== undefined ? { onError: options.onError } : {}),
  });
  const shutdown = new AbortController();
  const signal = AbortSignal.any([options.signal, shutdown.signal]);
  const computerFrames = options.client.computerFrames;
  const computer =
    options.computer ??
    (computerFrames === undefined
      ? undefined
      : {
          dispatch: (call: ComputerCall) =>
            rejectComputerCall({ computerFrames }, call).catch((error: unknown) => {
              options.onError?.(error, call.stepId);
            }),
        });
  const onEvent = createOarWorkerStreamEventHandler({
    dispatcher,
    ...(computer !== undefined ? { computer } : {}),
    onError: (error) => options.onError?.(error, ''),
    ...(options.onHello !== undefined ? { onHello: options.onHello } : {}),
    ...(options.onComputerScreen !== undefined
      ? { onComputerScreen: options.onComputerScreen }
      : {}),
    ...(options.onComputerClipboard !== undefined
      ? { onComputerClipboard: options.onComputerClipboard }
      : {}),
    ...(options.onBrowserAction !== undefined ? { onBrowserAction: options.onBrowserAction } : {}),
    ...(options.onMachineTool !== undefined ? { onMachineTool: options.onMachineTool } : {}),
    ...(options.onWorkspaceFileRead !== undefined
      ? { onWorkspaceFileRead: options.onWorkspaceFileRead }
      : {}),
    ...(options.onWorkspaceFileRaw !== undefined
      ? { onWorkspaceFileRaw: options.onWorkspaceFileRaw }
      : {}),
    ...(options.onWorkspaceTestMerge !== undefined
      ? { onWorkspaceTestMerge: options.onWorkspaceTestMerge }
      : {}),
    ...(options.onWorkerInput !== undefined ? { onWorkerInput: options.onWorkerInput } : {}),
    ...(options.onAccountLoginStart !== undefined
      ? { onAccountLoginStart: options.onAccountLoginStart }
      : {}),
    ...(options.onAccountLoginCode !== undefined
      ? { onAccountLoginCode: options.onAccountLoginCode }
      : {}),
    ...(options.onAccountLoginCancel !== undefined
      ? { onAccountLoginCancel: options.onAccountLoginCancel }
      : {}),
    ...(options.onRuntimeUpdate !== undefined ? { onRuntimeUpdate: options.onRuntimeUpdate } : {}),
    ...(options.onRuntimeCheckUpdates !== undefined
      ? { onRuntimeCheckUpdates: options.onRuntimeCheckUpdates }
      : {}),
    ...(options.onRuntimeReconcile !== undefined
      ? { onRuntimeReconcile: options.onRuntimeReconcile }
      : {}),
    ...(options.onCleanBrokenSymlinks !== undefined
      ? { onCleanBrokenSymlinks: options.onCleanBrokenSymlinks }
      : {}),
    ...(options.onAcpAgentAdd !== undefined ? { onAcpAgentAdd: options.onAcpAgentAdd } : {}),
    ...(options.onAcpAgentRemove !== undefined
      ? { onAcpAgentRemove: options.onAcpAgentRemove }
      : {}),
    ...(options.onDesktopInstall !== undefined
      ? { onDesktopInstall: options.onDesktopInstall }
      : {}),
    ...(options.onDesktopPermissionSettings !== undefined
      ? { onDesktopPermissionSettings: options.onDesktopPermissionSettings }
      : {}),
    ...(options.onDesktopStartDriver !== undefined
      ? { onDesktopStartDriver: options.onDesktopStartDriver }
      : {}),
    ...(options.onPtyOpen !== undefined ? { onPtyOpen: options.onPtyOpen } : {}),
    ...(options.onPtyClose !== undefined ? { onPtyClose: options.onPtyClose } : {}),
    ...(options.onModelCheck !== undefined ? { onModelCheck: options.onModelCheck } : {}),
    ...(options.onAccountSetActive !== undefined
      ? { onAccountSetActive: options.onAccountSetActive }
      : {}),
    ...(options.onAccountPatch !== undefined ? { onAccountPatch: options.onAccountPatch } : {}),
    ...(options.onAccountOrder !== undefined ? { onAccountOrder: options.onAccountOrder } : {}),
    ...(options.onAccountsRefresh !== undefined
      ? { onAccountsRefresh: options.onAccountsRefresh }
      : {}),
    ...(options.onAccountDelete !== undefined ? { onAccountDelete: options.onAccountDelete } : {}),
    ...(options.onAccountSync !== undefined ? { onAccountSync: options.onAccountSync } : {}),
    ...(options.onWake !== undefined ? { onWake: options.onWake } : {}),
    onShutdown: () => {
      shutdown.abort(new Error('the server told this Runner to stop'));
      options.onShutdown?.();
    },
  });
  const streamDone = runReconnectingStream({
    client: options.client,
    signal,
    onEvent,
    ...(options.onConnected !== undefined ? { onConnected: options.onConnected } : {}),
    ...(options.onDisconnected !== undefined ? { onDisconnected: options.onDisconnected } : {}),
    ...(options.log !== undefined ? { log: options.log } : {}),
    sleep: options.sleep ?? defaultSleep,
    initialBackoffMs: options.initialBackoffMs ?? DEFAULT_STREAM_BACKOFF_MS,
    maxBackoffMs: options.maxBackoffMs ?? DEFAULT_STREAM_BACKOFF_CAP_MS,
  });
  const finish = async () => {
    await streamDone;
    await dispatcher.dispose();
  };
  const done = finish();
  let disposing: Promise<void> | undefined;
  return {
    dispatcher,
    done,
    dispose() {
      disposing ??= (async () => {
        shutdown.abort(new Error('the OAR worker stream was disposed'));
        await done;
      })();
      return disposing;
    },
  };
}
