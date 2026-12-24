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
    ...(options.onBrowserFileChooserRespond !== undefined
      ? { onBrowserFileChooserRespond: options.onBrowserFileChooserRespond }
      : {}),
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
    ...(options.onSpeechModel !== undefined ? { onSpeechModel: options.onSpeechModel } : {}),
    ...(options.onTranscribeOpen !== undefined
      ? { onTranscribeOpen: options.onTranscribeOpen }
      : {}),
    ...(options.onVoiceSpeak !== undefined ? { onVoiceSpeak: options.onVoiceSpeak } : {}),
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
