import { isOarSessionCloseRejection } from '@cairn/oar-runtime/record-pump';
import type {
  ComputerCall,
  ComputerScreenRequest,
  MachineComputerFramesBody,
  MachineComputerFramesResponse,
  MachineOarSessionStatusBody,
  MachineOarWorkerAbortEvent,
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

export class OarWorkerSessionDispatcher {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly inputQueues = new Map<string, Map<number, OarWorkerInputQueue>>();
  private readonly controls = new Map<string, Map<number, OarWorkerControl>>();
  private accepting = true;

  constructor(private readonly options: OarWorkerDispatcherOptions) {}

  get inFlightCount(): number {
    return this.tails.size;
  }

  enqueue(event: MachineOarWorkerEvent): void {
    if (!this.accepting) throw new Error('the OAR worker dispatcher is disposed');
    const queue = new OarWorkerInputQueue();
    const control = new OarWorkerControl();
    let epochQueues = this.inputQueues.get(event.sessionId);
    if (!epochQueues) {
      epochQueues = new Map();
      this.inputQueues.set(event.sessionId, epochQueues);
    }
    epochQueues.set(event.runEpoch, queue);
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
    const control = this.controls.get(event.sessionId)?.get(event.runEpoch);
    if (!control) return;
    void control.abort().catch((error: unknown) => this.emitError(error, event.sessionId));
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
    const append = async (input: StreamAppendRequest): Promise<StreamAppendResponse> => {
      try {
        return await this.options.append(input);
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
      const control = this.controls.get(event.sessionId)?.get(event.runEpoch);
      if (!control) return;
      void control.dispose().catch((error: unknown) => this.emitError(error, event.sessionId));
      return;
    }
    this.accepting = false;
    return Promise.allSettled([...new Set(this.tails.values())]).then(() => {});
  }
}

export interface OarWorkerComputerReceiver {
  dispatch(call: ComputerCall): Promise<void> | void;
}

export interface OarWorkerStreamEventHandlerOptions {
  readonly dispatcher: Pick<
    OarWorkerSessionDispatcher,
    'enqueue' | 'input' | 'abort' | 'dispose' | 'stopTask'
  >;
  readonly onHello?: (connectionId: string) => void;
  readonly onComputerScreen?: (channel: ComputerScreenRequest) => void | Promise<void>;
  readonly onBrowserAction?: (
    event: Extract<MachineStreamEvent, { type: 'browser.action' }>,
  ) => void | Promise<void>;
  readonly onMachineTool?: (event: MachineToolCallEvent) => void | Promise<void>;
  readonly onWake?: () => void;
  readonly onShutdown?: () => void;
  /** Receives normalized computer calls; malformed calls are reported through `onError`. */
  readonly computer?: OarWorkerComputerReceiver;
  readonly onError?: (error: unknown) => void;
}

export function createOarWorkerStreamEventHandler(
  options: OarWorkerStreamEventHandlerOptions,
): (event: MachineStreamEvent) => void {
  return (event) => {
    if (event.type === 'hello') {
      options.onHello?.(event.connectionId);
      return;
    }
    if (event.type === 'wake') {
      options.onWake?.();
      return;
    }
    if (event.type === 'shutdown') {
      options.onShutdown?.();
      return;
    }
    if (event.type === 'computer') {
      const call = normalizeOarComputerCall(event.call);
      if (call === null) {
        options.onError?.(new Error('malformed OAR computer event'));
        return;
      }
      try {
        void Promise.resolve(options.computer?.dispatch(call)).catch((error: unknown) =>
          options.onError?.(error),
        );
      } catch (error) {
        options.onError?.(error);
      }
      return;
    }
    if (event.type === 'computer.screen') {
      void Promise.resolve(options.onComputerScreen?.(event.channel)).catch((error: unknown) =>
        options.onError?.(error),
      );
      return;
    }
    if (event.type === 'browser.action') {
      void Promise.resolve(options.onBrowserAction?.(event)).catch((error: unknown) =>
        options.onError?.(error),
      );
      return;
    }
    if (event.type === 'machine.tool') {
      void Promise.resolve(options.onMachineTool?.(event)).catch((error: unknown) =>
        options.onError?.(error),
      );
      return;
    }
    if (event.type === 'oar.worker') options.dispatcher.enqueue(event);
    if (event.type === 'oar.worker.input') options.dispatcher.input(event);
    if (event.type === 'oar.worker.abort') options.dispatcher.abort(event);
    if (event.type === 'oar.worker.dispose') options.dispatcher.dispose(event);
    if (event.type === 'oar.worker.stopTask') options.dispatcher.stopTask(event);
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
  readonly onBrowserAction?: (
    event: Extract<MachineStreamEvent, { type: 'browser.action' }>,
  ) => void | Promise<void>;
  readonly onMachineTool?: (event: MachineToolCallEvent) => void | Promise<void>;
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
    ...(options.onBrowserAction !== undefined ? { onBrowserAction: options.onBrowserAction } : {}),
    ...(options.onMachineTool !== undefined ? { onMachineTool: options.onMachineTool } : {}),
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
