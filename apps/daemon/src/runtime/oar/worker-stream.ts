import type {
  ComputerCall,
  MachineComputerFramesBody,
  MachineComputerFramesResponse,
  MachineOarSessionStatusBody,
  MachineOarWorkerControlResultBody,
  MachineStreamEvent,
  StreamAppendRequest,
  StreamAppendResponse,
} from '@cairn/shared';
import { sleep as defaultSleep } from '@cairn/shared';
import type { OarWorkerAdapterOptions } from './worker-adapter.js';
import {
  type OarWorkerDispatcherOptions,
  type OarWorkerHeldSession,
  type OarWorkerInput,
  OarWorkerSessionDispatcher,
  type OarWorkerSessionRunner,
} from './worker-stream-dispatcher.js';
import {
  createOarWorkerStreamEventHandler,
  type MachineAccountSyncStreamEvent,
  type OarWorkerComputerReceiver,
  type OarWorkerStreamCallbackOptions,
  type OarWorkerStreamEventHandlerOptions,
} from './worker-stream-events.js';

export {
  createOarWorkerStreamEventHandler,
  type MachineAccountSyncStreamEvent,
  type OarWorkerComputerReceiver,
  type OarWorkerDispatcherOptions,
  type OarWorkerHeldSession,
  type OarWorkerInput,
  OarWorkerSessionDispatcher,
  type OarWorkerSessionRunner,
  type OarWorkerStreamEventHandlerOptions,
};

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

const DEFAULT_STREAM_BACKOFF_MS = 1_000;
const DEFAULT_STREAM_BACKOFF_CAP_MS = 30_000;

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

export interface OarWorkerMachineStreamOptions extends OarWorkerStreamCallbackOptions {
  readonly client: OarWorkerMachineStreamClient;
  readonly signal: AbortSignal;
  readonly runSession?: OarWorkerSessionRunner;
  readonly adapter?: Omit<OarWorkerAdapterOptions, 'append' | 'reportStatus'>;
  readonly onError?: (error: unknown, sessionId: string) => void;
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
  dispose(options?: { readonly force?: boolean }): Promise<void>;
}

async function interruptibleSleep(
  ms: number,
  signal: AbortSignal,
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  if (signal.aborted) return;
  let onAbort: (() => void) | undefined;
  try {
    await Promise.race([
      sleep(ms),
      new Promise<void>((resolve) => {
        onAbort = () => resolve();
        if (signal.aborted) resolve();
        else signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort !== undefined) {
      signal.removeEventListener('abort', onAbort);
    }
  }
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
    let connectedAt: number | null = null;
    let receivedEvent = false;
    try {
      await options.client.stream(
        options.signal,
        (event) => {
          receivedEvent = true;
          options.onEvent(event);
        },
        () => {
          connectedAt = Date.now();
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
      if (receivedEvent || (connectedAt !== null && Date.now() - connectedAt >= 5_000)) {
        backoff = options.initialBackoffMs;
      }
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
  const {
    client,
    signal: outerSignal,
    runSession,
    adapter,
    onError,
    onConnected: _onConnected,
    onDisconnected: _onDisconnected,
    computer: customComputer,
    log: _log,
    sleep: _sleep,
    initialBackoffMs: _initialBackoffMs,
    maxBackoffMs: _maxBackoffMs,
    onShutdown,
    ...streamCallbacks
  } = options;
  const dispatcher = new OarWorkerSessionDispatcher({
    append: (input) => client.appendOarSessionRecords(input.sessionId, input),
    reportStatus: (input) => client.reportOarSessionStatus(input.sessionId, input),
    ...(client.reportOarWorkerControlResult !== undefined
      ? {
          reportControlResult: (sessionId, body) =>
            client.reportOarWorkerControlResult?.(sessionId, body) ?? Promise.resolve(),
        }
      : {}),
    ...(runSession !== undefined ? { runSession } : {}),
    ...(adapter !== undefined ? { adapter } : {}),
    ...(onError !== undefined ? { onError } : {}),
  });
  const shutdown = new AbortController();
  const signal = AbortSignal.any([outerSignal, shutdown.signal]);
  const computerFrames = client.computerFrames;
  const computer =
    customComputer ??
    (computerFrames === undefined
      ? undefined
      : {
          dispatch: (call: ComputerCall) =>
            rejectComputerCall({ computerFrames }, call).catch((error: unknown) => {
              onError?.(error, call.stepId);
            }),
        });
  const onEvent = createOarWorkerStreamEventHandler({
    ...streamCallbacks,
    dispatcher,
    ...(computer !== undefined ? { computer } : {}),
    onError: (error) => onError?.(error, ''),
    onShutdown: () => {
      shutdown.abort(new Error('the server told this Runner to stop'));
      onShutdown?.();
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
  let forceDispose = false;
  const finish = async () => {
    await streamDone;
    await dispatcher.dispose(forceDispose ? { force: true } : undefined);
  };
  const done = finish();
  let disposing: Promise<void> | undefined;
  return {
    dispatcher,
    done,
    dispose(disposeOptions?: { readonly force?: boolean }) {
      if (disposeOptions?.force === true) {
        forceDispose = true;
        void dispatcher.dispose({ force: true });
      }
      disposing ??= (async () => {
        shutdown.abort(new Error('the OAR worker stream was disposed'));
        await done;
      })();
      return disposing;
    },
  };
}
