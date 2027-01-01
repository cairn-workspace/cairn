import {
  isQuotaContinueOrigin,
  redactSecrets,
  type StreamRecordInput,
  SYSTEM_QUOTA_CONTINUE_PROMPT,
} from '@cairn/shared';
import type { RawEvent, VoyageRecorder } from '../harnesses/runtimes.js';
import type { HostToolsBridge, HttpHostToolsBridge } from '../mcp/mcp.js';
import type { LazyStdioMcp } from '../mcp/stdio-mcp-proxy.js';
import { outputLimitStop } from '../quota/output-limit.js';
import { runBestEffort, runBestEffortSync } from './adapter-cleanup.js';
import {
  createOarRuntimeClientFor,
  createOarWorkerLifecycle,
  type OarRuntimeClient,
  type OarRuntimeSession,
  type OarWorkerInput,
  OarWorkerInputSource,
  runtimeInputIdForClientMessage,
} from './adapter-control.js';
import {
  forwardOarWorkerInputs,
  messageOf,
  type OarWorkerAdapterOptions,
  type OarWorkerRunInput,
  type OarWorkerRunResult,
  raceTerminal,
  reportStatusWithRetry,
  type TerminalState,
  turnFailureMessage,
  unavailableInstallationMessage,
} from './adapter-helpers.js';
import { setupAdapterHostBridge } from './adapter-host-bridge.js';
import {
  HostToolsOpenAbortedError,
  HostToolsUnavailableError,
} from './adapter-host-tools-readiness.js';
import { openAndBindAdapterLifecycle } from './adapter-lifecycle-open.js';
import { attachSessionStreamObserver } from './adapter-stream-observer.js';
import type { OarWorkerLifecycle } from './lifecycle.js';
import { ownedFirstTurnPromptGuidanceForRuntime } from './owned-capabilities.js';
import { isTerminalOarAppendError, OarStreamRecordPump } from './record-pump.js';
import {
  classifyOarFailureClass,
  isNoActiveTurnRejection,
  type OarStreamRecordPart,
} from './stream-mapper.js';

export {
  buildCredentialFreeMcpServers,
  CAIRN_WORKER_DELIVERY_INSTRUCTIONS,
  type CreateOarRuntimeClientOptions,
  createBotiverseAntigravityClient,
  createOarRuntimeClientFor,
  createOarWorkerLifecycle,
  mapOarRawEvent,
  type OarControlOutcome,
  type OarDeliverResult,
  type OarRuntimeClient,
  type OarRuntimeSession,
  type OarSessionTerminal,
  OarStreamRecordPump,
  OarWorkerControl,
  type OarWorkerControlTerminal,
  type OarWorkerInput,
  type OarWorkerInputQueue,
  OarWorkerInputSource,
  type OarWorkerLifecycleBindingOptions,
  resolveDefaultPiRuntime,
  runtimeInputIdForClientMessage,
  VERIFIER_DISALLOWED_TOOLS,
  VERIFIER_READONLY_TOOLS,
} from './adapter-control.js';
export {
  askSideQuestion,
  classifyOarSessionError,
  DEFAULT_OAR_STALL_AFTER_MS,
  filterConflictingStdioMcpServers,
  forkOarRuntimeSession,
  forwardOarWorkerInputs,
  isTransientConnectionError,
  type OarReportSessionStatus,
  type OarSessionErrorClassification,
  type OarSessionForkResult,
  type OarWorkerAdapterOptions,
  type OarWorkerHostToolsBridgeOptions,
  type OarWorkerHostToolsLive,
  type OarWorkerLifecycleAdapterOptions,
  type OarWorkerReopenContext,
  type OarWorkerRunInput,
  type OarWorkerRunResult,
  type OarWorkerTerminalStreamContext,
  OPTIONAL_REFUSABLE_OPTIONS,
  openOarRuntimeSession,
  type TransientOpenRetryOptions,
  verifierDisallowedToolsForRuntime,
} from './adapter-helpers.js';

export async function runOarWorkerSession(
  input: OarWorkerRunInput,
  options: OarWorkerAdapterOptions,
): Promise<OarWorkerRunResult> {
  const runtime = input.runtime ?? 'antigravity';
  const client = options.createClient
    ? options.createClient(runtime)
    : createOarRuntimeClientFor(runtime);

  let lifecycle: OarWorkerLifecycle | undefined;
  let pump: OarStreamRecordPump | undefined;
  let currentSession: OarRuntimeSession | undefined;
  let openedSession: OarRuntimeSession | undefined;
  let runtimeSessionId: string | null = null;
  let unsubscribe: (() => void) | undefined;
  let voyageRecorder: VoyageRecorder | undefined;
  let hostToolsBridge: HostToolsBridge | HttpHostToolsBridge | undefined;
  const stdioMcpServers: LazyStdioMcp[] = [];
  const hostToolsCleanups: Array<() => Promise<void> | void> = [];
  // An unsupported `appendSystemPrompt` is recorded before the lifecycle exists, then
  // replayed into the epoch the lifecycle actually runs (a resumed epoch may differ).
  const openDropParts: OarStreamRecordPart[] = [];

  const annotateSteerRestart = (
    parts: readonly OarStreamRecordPart[],
  ): readonly OarStreamRecordPart[] => {
    if (interruptDeliveriesInFlight === 0) return parts;
    return parts.map((part) => {
      if (part.kind !== 'lifecycle') return part;
      if (typeof part.payload !== 'object' || part.payload === null) return part;
      const payload = part.payload as Record<string, unknown>;
      const ev = typeof payload.event === 'string' ? payload.event : '';
      const out = typeof payload.outcome === 'string' ? payload.outcome : '';
      const isAbortEvent =
        ev === 'abort_requested' ||
        ev === 'turn_aborted' ||
        (ev === 'turn_ended' && /^(aborted|cancelled|canceled|interrupted|stopped)$/.test(out));
      if (!isAbortEvent) return part;
      return {
        ...part,
        payload: { ...payload, steerRestart: true, reason: 'steer_restart' },
      };
    });
  };

  const enqueueParts = (rawParts: readonly OarStreamRecordPart[]): void => {
    const parts = annotateSteerRestart(rawParts);
    if (pump?.failure !== undefined) return;
    if (lifecycle?.phase === 'active') {
      pump?.enqueueStamped(
        lifecycle
          .enqueue(parts)
          .map(({ oarSeq, at, kind, payload }) => ({ oarSeq, at, kind, payload })),
      );
      return;
    }
    pump?.enqueue(parts);
  };

  let runtimeTerminal: TerminalState | undefined;
  let failureOverride: string | undefined;
  let resolveTerminalSeen!: (state: TerminalState) => void;
  let terminalSeen = new Promise<TerminalState>((resolve) => {
    resolveTerminalSeen = resolve;
  });
  // A warm follow-up starts a new turn on the same session: the previous turn's terminal
  // must not settle it, so each turn gets its own terminal and its own wait.
  function armNextTurn(): void {
    runtimeTerminal = undefined;
    terminalSeen = new Promise<TerminalState>((resolve) => {
      resolveTerminalSeen = resolve;
    });
  }
  const inputSource =
    options.inputs !== undefined ? new OarWorkerInputSource(options.inputs) : undefined;
  // The keepalive only holds a session when the host wires both a live input channel and a
  // lifecycle (which carries the keepalive TTL); otherwise the run settles at turn end.
  const holdWarm = inputSource !== undefined && options.lifecycle !== undefined;
  let resolveWarmExpired: () => void = () => {};
  let warmEnded = false;
  let warmHolding = false;

  function signalRuntimeTerminal(state: TerminalState): void {
    if (runtimeTerminal) return;
    runtimeTerminal = state;
    resolveTerminalSeen(state);
  }

  void options.control?.terminal.then((state) => signalRuntimeTerminal(state));

  function failRun(error: unknown): void {
    const message = messageOf(error);
    failureOverride ??= message;
    signalRuntimeTerminal({ status: 'failed', error: message });
  }

  const stopTaskRequestIds = new Set<string>();
  let lastForkAnchor: string | undefined;
  let interruptDeliveriesInFlight = 0;
  let interruptAbortedTurn = false;

  function observeTerminal(record: RawEvent): void {
    const controlTerminal = options.control?.terminalState;
    if (controlTerminal !== undefined) {
      signalRuntimeTerminal(controlTerminal);
      return;
    }
    if (record.kind === 'frame') {
      const outputLimitReason = outputLimitStop(record);
      if (outputLimitReason !== undefined) {
        signalRuntimeTerminal({ status: 'failed', error: outputLimitReason });
        return;
      }
      for (const event of record.body.events) {
        if (event.kind === 'turn_ended' && record.agentPath.length === 0) {
          if (typeof event.forkAnchor === 'string' && event.forkAnchor.trim() !== '') {
            lastForkAnchor = event.forkAnchor;
          }
          if (event.outcome.kind === 'completed') {
            if (interruptDeliveriesInFlight > 0) {
              interruptAbortedTurn = true;
            } else {
              signalRuntimeTerminal({ status: 'completed' });
            }
          } else if (event.outcome.kind === 'aborted' && interruptDeliveriesInFlight > 0) {
            interruptAbortedTurn = true;
          } else {
            signalRuntimeTerminal({
              status: 'failed',
              error: turnFailureMessage(event.outcome, runtime),
            });
          }
        } else if (
          event.kind === 'input_dropped' &&
          record.agentPath.length === 0 &&
          interruptDeliveriesInFlight === 0
        ) {
          signalRuntimeTerminal({
            status: 'failed',
            error: `the runtime dropped the worker input: ${event.reason}`,
          });
        }
      }
      return;
    }
    if (record.kind === 'request') {
      if (record.body.kind === 'stop_task') stopTaskRequestIds.add(record.id);
      return;
    }
    if (record.kind !== 'response') return;
    if (record.body.kind === 'rejected') {
      if (stopTaskRequestIds.has(record.requestId) || isNoActiveTurnRejection(record.body.code)) {
        return;
      }
      signalRuntimeTerminal({
        status: 'failed',
        error: `${record.body.code}: ${record.body.reason}`,
      });
    } else if (record.body.kind === 'released') {
      if (warmHolding) {
        resolveWarmExpired();
        return;
      }
      signalRuntimeTerminal({
        status: 'failed',
        error: `the runtime released the session before completion: ${record.body.reason}`,
      });
    } else if (record.body.kind === 'exited') {
      if (warmHolding) {
        resolveWarmExpired();
        return;
      }
      const code = record.body.code === null ? 'unknown' : String(record.body.code);
      const reason = record.body.reason !== undefined ? `: ${record.body.reason}` : '';
      signalRuntimeTerminal({
        status: 'failed',
        error: `the ${runtime} runtime exited before completion (${code})${reason}`,
      });
    }
  }

  /**
   * Settle the finished turn on the server, then keep the session warm for a follow-up. Resolves
   * with the follow-up input, or null once the keepalive expires or the server stops the worker.
   */
  async function holdWarmIdle(
    warming: OarWorkerLifecycle,
    liveSession: OarRuntimeSession,
  ): Promise<OarWorkerInput | null> {
    if (inputSource === undefined) return null;
    let warmSessionEnded = false;
    const expired = new Promise<null>((resolve) => {
      resolveWarmExpired = () => {
        warmSessionEnded = true;
        resolve(null);
      };
    });
    warming.enterWarmIdle();
    // `completed` fires the turn's completion effects (notification, todo, automation); the
    // `warm_idle` that follows reopens the session for owner input in the same epoch.
    await reportStatusWithRetry(
      options.reportStatus,
      {
        sessionId: input.sessionId,
        status: 'completed',
        runEpoch: warming.runEpoch,
        runtimeSessionId: liveSession.id,
      },
      options,
    );
    const warmResponse = await reportStatusWithRetry(
      options.reportStatus,
      {
        sessionId: input.sessionId,
        status: 'warm_idle',
        runEpoch: warming.runEpoch,
        runtimeSessionId: liveSession.id,
      },
      options,
    );
    const warmRetention =
      warmResponse !== null &&
      typeof warmResponse === 'object' &&
      'warmRetention' in warmResponse &&
      (warmResponse.warmRetention === 'preserve' ||
        warmResponse.warmRetention === 'reclaim_promptly')
        ? warmResponse.warmRetention
        : undefined;
    const hasPendingInput = () =>
      inputSource.hasPending() || options.control?.hasPendingInput === true;
    if (warmRetention !== undefined && !hasPendingInput()) {
      warming.setWarmRetention(warmRetention);
    }
    if (!hasPendingInput()) {
      options.control?.setWarmIdle(true, warmRetention);
    }
    warmHolding = true;
    try {
      const stopped = (options.control?.terminal ?? new Promise<never>(() => {})).then(() => null);
      const ended = Promise.race([expired, stopped]);
      // The keepalive may have expired, or the host stopped the worker, while the status reports
      // were in flight: a queued input must not reopen a lifecycle that is already disposed.
      const settled = () =>
        warmSessionEnded ||
        warming.phase !== 'warm_idle' ||
        options.control?.terminalState !== undefined ||
        options.control?.warmForbidden === true;
      if (settled()) return null;
      if (hasPendingInput()) {
        const followUp = await Promise.race([inputSource.nextUnless(stopped), stopped]);
        return followUp !== null && settled() ? null : followUp;
      }
      const followUp = await Promise.race([inputSource.nextUnless(ended), ended]);
      return followUp !== null && settled() ? null : followUp;
    } finally {
      warmHolding = false;
      options.control?.setWarmIdle(false);
    }
  }

  const ensurePump = (initialPending?: readonly StreamRecordInput[]): OarStreamRecordPump => {
    if (pump !== undefined) return pump;
    const owner = lifecycle;
    pump = new OarStreamRecordPump({
      sessionId: input.sessionId,
      runEpoch: owner?.runEpoch ?? input.runEpoch,
      ...(owner !== undefined
        ? { allocateOarSeq: () => owner.takeOarSeq() }
        : options.initialNextOarSeq !== undefined
          ? { initialOarSeq: options.initialNextOarSeq }
          : {}),
      ...(initialPending !== undefined && initialPending.length > 0 ? { initialPending } : {}),
      append: (appendInput) =>
        options.append(appendInput).then((response) => {
          // Durable immediately: the server accepted these records, so a restart must not
          // replay them from a stale watermark.
          const lastRecord = appendInput.records.at(-1);
          if (lastRecord !== undefined) owner?.ackThroughOarSeq(lastRecord.oarSeq);
          return response;
        }),
      ...(options.appendBatchSize !== undefined ? { batchSize: options.appendBatchSize } : {}),
      ...(options.retryBaseMs !== undefined ? { retryBaseMs: options.retryBaseMs } : {}),
      ...(options.retryMaxMs !== undefined ? { retryMaxMs: options.retryMaxMs } : {}),
      ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
      onTerminalFailure: (appendError) => failRun(`stream append failed: ${appendError.message}`),
    });
    return pump;
  };

  const emitTerminalStreamRecords = async (
    status: 'completed' | 'failed',
    error?: string,
  ): Promise<void> => {
    if (options.terminalStreamRecords === undefined) return;
    const parts = await options.terminalStreamRecords({
      input,
      status,
      ...(error !== undefined ? { error } : {}),
    });
    if (parts.length === 0) return;
    const receiptPump = ensurePump();
    receiptPump.enqueue(parts);
    await receiptPump.waitForIdle();
  };

  try {
    const cwd = input.cwd;
    if (cwd === undefined) {
      throw new Error(`OAR worker session ${input.sessionId} requires a resolved cwd`);
    }
    const resolvedInput: OarWorkerRunInput & { readonly cwd: string } = { ...input, cwd };
    if (options.control?.terminalState !== undefined) {
      throw new HostToolsOpenAbortedError();
    }
    const installation = await client.probeInstallation();
    if (installation.kind !== 'available') {
      throw new Error(unavailableInstallationMessage(installation, runtime));
    }
    if (options.control?.terminalState !== undefined) {
      throw new HostToolsOpenAbortedError();
    }
    const bridgeSetup = await setupAdapterHostBridge({
      runtime,
      input: resolvedInput,
      options,
      getRunEpoch: () => lifecycle?.runEpoch ?? input.runEpoch,
    });
    hostToolsBridge = bridgeSetup.hostToolsBridge;
    stdioMcpServers.push(...bridgeSetup.stdioMcpServers);
    hostToolsCleanups.push(...bridgeSetup.hostToolsCleanups);
    if (options.control?.terminalState !== undefined) {
      throw new HostToolsOpenAbortedError();
    }

    const readinessBridge =
      options.createClient === undefined &&
      hostToolsBridge !== undefined &&
      'resetOpenReadiness' in hostToolsBridge &&
      hostToolsBridge.resetOpenReadiness !== undefined &&
      hostToolsBridge.lastToolsListCompletedAt !== undefined
        ? {
            resetOpenReadiness: hostToolsBridge.resetOpenReadiness,
            lastToolsListCompletedAt: hostToolsBridge.lastToolsListCompletedAt,
          }
        : undefined;
    const bound = await openAndBindAdapterLifecycle({
      runtime,
      client,
      installation,
      resolvedInput,
      rawInput: input,
      options,
      mcpServers: bridgeSetup.mcpServers,
      hasDeferredMcpTools: bridgeSetup.hasDeferredMcpTools,
      ...(readinessBridge !== undefined ? { hostToolsReadiness: readinessBridge } : {}),
      openDropParts,
      onWarmDisposed: () => resolveWarmExpired(),
      onOpenedSession: (s) => {
        openedSession = s;
      },
      onLifecycle: (lc) => {
        lifecycle = lc;
      },
      onCurrentSession: (s) => {
        currentSession = s;
      },
    });
    lifecycle = bound.lifecycle;
    currentSession = bound.session;

    const session = currentSession;
    options.control?.attach(session);
    runtimeSessionId = session.id;
    const pendingReplay = lifecycle?.unackedBuffer
      .filter((record) => record.runEpoch === lifecycle?.runEpoch)
      .map(({ oarSeq, at, kind, payload }) => ({ oarSeq, at, kind, payload }));
    pump = ensurePump(pendingReplay);

    if (resolvedInput.model) {
      enqueueParts([
        {
          at: Date.now(),
          kind: 'lifecycle',
          payload: { event: 'model', model: resolvedInput.model },
        },
      ]);
    }
    if (openDropParts.length > 0) enqueueParts(openDropParts);

    const observer = attachSessionStreamObserver({
      runtime,
      input,
      options,
      session,
      enqueueParts,
      observeTerminal,
      signalRuntimeTerminal,
      isWarmHolding: () => warmHolding || lifecycle?.phase === 'warm_idle',
      onWarmSessionEnded: () => resolveWarmExpired(),
      onError: (error) => pump?.fail(error),
    });
    unsubscribe = observer.unsubscribe;
    voyageRecorder = observer.voyageRecorder;

    // The open control records are the head of this epoch. They must be durable
    // before work starts; a sequence conflict here means the epoch is unusable.
    await pump.waitForIdle();
    if (runtimeTerminal === undefined) {
      await reportStatusWithRetry(
        options.reportStatus,
        {
          sessionId: input.sessionId,
          status: 'active',
          runEpoch: lifecycle.runEpoch,
          runtimeSessionId: session.id,
        },
        options,
      );
    }

    if (runtimeTerminal === undefined) {
      const promptImages =
        input.promptImages !== undefined &&
        input.promptImages.length > 0 &&
        session.capabilities?.images !== false
          ? input.promptImages
          : undefined;
      const promptOptions =
        promptImages === undefined && input.promptOrigin === undefined
          ? undefined
          : {
              ...(promptImages !== undefined ? { images: promptImages } : {}),
              ...(input.promptOrigin !== undefined ? { origin: input.promptOrigin } : {}),
            };
      const nativeQuotaContinue =
        bound.resumeDisposition === 'direct-resumed' && isQuotaContinueOrigin(input.promptOrigin);
      const firstTurnPrompt = nativeQuotaContinue
        ? SYSTEM_QUOTA_CONTINUE_PROMPT
        : ownedFirstTurnPromptGuidanceForRuntime(
            runtime,
            input.prompt,
            options.createClient === undefined,
          );
      const promptOutcome = await raceTerminal(
        session.prompt(firstTurnPrompt, promptOptions),
        terminalSeen,
      );
      if (!promptOutcome.terminal && promptOutcome.value.kind === 'rejected') {
        signalRuntimeTerminal({
          status: 'failed',
          error: `${promptOutcome.value.code}: ${promptOutcome.value.reason}`,
        });
      }
    }
    for (;;) {
      const inputForwarder =
        inputSource === undefined || runtimeTerminal !== undefined
          ? undefined
          : forwardOarWorkerInputs({
              session,
              pump,
              inputs: inputSource,
              terminalSeen,
              isTerminal: () => runtimeTerminal !== undefined,
              rejectInput: (error) =>
                signalRuntimeTerminal({
                  status: 'failed',
                  error: `worker input rejected: ${error}`,
                }),
              enqueue: enqueueParts,
              onBeginInterruptDeliver: () => {
                interruptDeliveriesInFlight += 1;
              },
              onEndInterruptDeliver: (landed) => {
                interruptDeliveriesInFlight = Math.max(0, interruptDeliveriesInFlight - 1);
                if (landed === 'prompted') {
                  interruptAbortedTurn = false;
                } else if (
                  interruptDeliveriesInFlight === 0 &&
                  interruptAbortedTurn &&
                  landed === 'rejected'
                ) {
                  interruptAbortedTurn = false;
                  signalRuntimeTerminal({
                    status: 'failed',
                    error: 'interrupt steer delivery rejected after abort',
                  });
                }
              },
            }).catch((error) => failRun(error));
      await terminalSeen;
      if (inputForwarder !== undefined) await inputForwarder;
      if (
        !holdWarm ||
        options.control?.warmForbidden === true ||
        lifecycle.phase !== 'active' ||
        runtimeTerminal?.status !== 'completed' ||
        failureOverride !== undefined
      ) {
        break;
      }
      await pump.waitForIdle();
      await emitTerminalStreamRecords('completed');
      const followUp = await holdWarmIdle(lifecycle, session);
      if (followUp === null) {
        warmEnded = true;
        break;
      }
      // The follow-up continues the live session in the same epoch: no cold start, no bump.
      lifecycle.reuse();
      options.control?.clearPendingInput();
      armNextTurn();
      await reportStatusWithRetry(
        options.reportStatus,
        {
          sessionId: input.sessionId,
          status: 'active',
          runEpoch: lifecycle.runEpoch,
          runtimeSessionId: session.id,
        },
        options,
      );
      enqueueParts([
        {
          kind: 'user',
          at: Date.now(),
          payload: {
            text: followUp.text,
            ...(followUp.clientMessageId !== undefined
              ? { clientMessageId: followUp.clientMessageId }
              : {}),
            ...(followUp.origin !== undefined ? { origin: followUp.origin } : {}),
          },
        },
      ]);
      await pump.waitForIdle();
      const followUpImages =
        followUp.images !== undefined &&
        followUp.images.length > 0 &&
        session.capabilities?.images !== false
          ? followUp.images
          : undefined;
      const racedFollowUpDelivery = await raceTerminal(
        session.deliver(followUp.text, {
          ...(followUp.clientMessageId !== undefined
            ? { inputId: runtimeInputIdForClientMessage(followUp.clientMessageId) }
            : {}),
          ...(followUpImages !== undefined ? { images: followUpImages } : {}),
        }),
        terminalSeen,
      );
      if (racedFollowUpDelivery.terminal) break;
      const followUpDelivery = racedFollowUpDelivery.value;
      if (followUp.clientMessageId !== undefined) {
        const outcome =
          followUpDelivery.landed === 'rejected'
            ? 'rejected'
            : followUpDelivery.landed === 'queued'
              ? 'queued'
              : 'landed';
        if (outcome === 'rejected') {
          inputSource.releaseRejected(followUp.clientMessageId);
        } else {
          inputSource.markDelivered(followUp.clientMessageId);
        }
        enqueueParts([
          {
            kind: 'lifecycle',
            at: Date.now(),
            payload: {
              event: 'input_delivery',
              clientMessageId: followUp.clientMessageId,
              outcome,
              ...(followUpDelivery.landed === 'rejected'
                ? { code: followUpDelivery.code, reason: followUpDelivery.reason }
                : {}),
            },
          },
        ]);
        await pump.waitForIdle();
      }
      if (followUpDelivery.landed === 'rejected') {
        signalRuntimeTerminal({
          status: 'failed',
          error: `${followUpDelivery.code}: ${followUpDelivery.reason}`,
        });
      }
    }
  } catch (error) {
    if (error instanceof HostToolsOpenAbortedError) {
      if (options.control?.terminalState !== undefined) {
        signalRuntimeTerminal(options.control.terminalState);
      }
    } else {
      const message = messageOf(error);
      failRun(error);
      const redacted = String(redactSecrets(message).value);
      const alreadyEmitted =
        pump?.unackedRecords.some(
          (r) =>
            r.kind === 'error' &&
            typeof (r.payload as { reason?: unknown })?.reason === 'string' &&
            (r.payload as { reason: string }).reason === redacted,
        ) ?? false;
      const streamTerminated = pump?.failure !== undefined || isTerminalOarAppendError(error);
      if (!alreadyEmitted && !streamTerminated) {
        const errorRecord = {
          at: Date.now(),
          kind: 'error' as const,
          payload: {
            code: error instanceof HostToolsUnavailableError ? error.code : 'runtime_exit',
            failure: classifyOarFailureClass({
              code: error instanceof HostToolsUnavailableError ? error.code : 'runtime_exit',
              reason: redacted,
            }),
            ...(input.model ? { model: input.model } : {}),
            reason: redacted,
          },
        };
        if (pump !== undefined && lifecycle !== undefined) {
          enqueueParts([errorRecord]);
        } else {
          // Open failed before pump/lifecycle creation: route through the single epoch pump so the
          // failure record and any later terminalStreamRecords share one monotonic oarSeq sequence.
          try {
            const failurePump = ensurePump();
            if (openDropParts.length > 0) {
              failurePump.enqueue(openDropParts);
              openDropParts.length = 0;
            }
            failurePump.enqueue([errorRecord]);
            await failurePump.waitForIdle();
          } catch {
            // Best effort; status report below will still carry the failure.
          }
        }
      }
    }
  }

  try {
    // Flush everything the runtime emitted before teardown; a failed append is terminal here.
    if (pump !== undefined) {
      try {
        await pump.waitForIdle();
      } catch (error) {
        failureOverride ??= `stream append failed: ${messageOf(error)}`;
      }
    }
    const settled = runtimeTerminal;
    const settledCompleted = failureOverride === undefined && settled?.status === 'completed';
    if (lifecycle !== undefined) {
      if (settledCompleted && lifecycle.phase === 'active') lifecycle.enterWarmIdle();
      try {
        await lifecycle.drain();
      } catch (error) {
        failureOverride ??= `disposing the ${runtime} session failed: ${messageOf(error)}`;
      }
    } else {
      const fallback = currentSession ?? openedSession;
      if (fallback !== undefined) {
        try {
          await fallback.dispose();
        } catch (error) {
          failureOverride ??= `disposing the ${runtime} session failed: ${messageOf(error)}`;
        }
      }
    }

    // Dispose may emit final lifecycle/terminal records. Keep the subscription live through
    // teardown and flush them before unsubscribing, otherwise they are silently dropped.
    if (pump !== undefined) {
      try {
        await pump.waitForIdle();
      } catch (error) {
        failureOverride ??= `stream append failed: ${messageOf(error)}`;
      }
    }
    unsubscribe?.();

    const terminal = runtimeTerminal ?? {
      status: 'failed' as const,
      error: `the ${runtime} runtime produced no terminal signal`,
    };
    const terminalStatus = failureOverride !== undefined ? 'failed' : terminal.status;
    const terminalError = failureOverride ?? terminal.error;
    runBestEffortSync('finalize voyage recorder', () => {
      voyageRecorder?.end(terminalError ?? terminalStatus);
    });
    // Warm-ended sessions already emitted their turn's terminal records before reporting
    // `completed`; emitting again here would duplicate them on keepalive expiry or stop.
    if (!(warmEnded && failureOverride === undefined)) {
      await emitTerminalStreamRecords(terminalStatus, terminalError);
    }
    // A warm session that ended by keepalive or stop was already reported `completed` at its
    // last turn end; closing it must not fire a second completion.
    try {
      await reportStatusWithRetry(
        options.reportStatus,
        {
          sessionId: input.sessionId,
          status: warmEnded && failureOverride === undefined ? 'disposed' : terminalStatus,
          runEpoch: lifecycle?.runEpoch ?? input.runEpoch,
        },
        options,
      );
    } catch (error) {
      // The server refused the session for good (closed, stale epoch): no replay can land.
      if (isTerminalOarAppendError(error)) lifecycle?.discardUnacked();
      throw error;
    }
    lifecycle?.discardUnacked();
    return {
      status: terminalStatus,
      runtimeSessionId,
      ...(terminalError !== undefined ? { error: terminalError } : {}),
      ...(lastForkAnchor !== undefined ? { lastForkAnchor } : {}),
      unackedRecords: pump?.unackedRecords ?? [],
    };
  } finally {
    options.control?.settleUnattached();
    await Promise.allSettled(
      hostToolsCleanups.map((cleanup) => Promise.resolve().then(() => cleanup())),
    );
    await runBestEffort('close host tools bridge', () => hostToolsBridge?.close());
    await Promise.allSettled(
      stdioMcpServers.map((server) => Promise.resolve().then(() => server.close())),
    );
  }
}

export type OarSession = OarRuntimeSession;
export type OarSessionClient = OarRuntimeClient;
export type OarSessionRunInput = OarWorkerRunInput;
export type OarSessionAdapterOptions = OarWorkerAdapterOptions;
export type OarSessionRunResult = OarWorkerRunResult;
export {
  createOarWorkerLifecycle as createOarSessionLifecycle,
  runOarWorkerSession as runOarSession,
};
