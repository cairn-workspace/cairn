import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  acpToolCallBudgetMs,
  isFastModeServiceTier,
  redactSecrets,
  type StreamRecordInput,
} from '@cairn/shared';
import { runBestEffort, runBestEffortSync } from './adapter-cleanup.js';
import {
  CAIRN_WORKER_DELIVERY_INSTRUCTIONS,
  createOarRuntimeClientFor,
  createOarWorkerLifecycle,
  type OarRuntimeClient,
  type OarRuntimeSession,
  type OarWorkerInput,
  OarWorkerInputSource,
  oarWorkerSessionHandle,
  runtimeInputIdForClientMessage,
} from './adapter-control.js';
import {
  classifyOarSessionError,
  DEFAULT_OAR_STALL_AFTER_MS,
  filterConflictingStdioMcpServers,
  forwardOarWorkerInputs,
  messageOf,
  type OarWorkerAdapterOptions,
  type OarWorkerHostToolsLive,
  type OarWorkerRunInput,
  type OarWorkerRunResult,
  openOarRuntimeSession,
  raceTerminal,
  reportStatusWithRetry,
  retryTransientRuntimeOpen,
  type TerminalState,
  type TransientOpenRetryOptions,
  turnFailureMessage,
  unavailableInstallationMessage,
  verifierDisallowedToolsForRuntime,
} from './adapter-helpers.js';
import type { OarWorkerLifecycle } from './lifecycle.js';
import {
  buildCredentialFreeMcpServers,
  buildHostToolsBridgeMcpServer,
  type HostToolDefinition,
  type HostToolsBridge,
  type HttpHostToolsBridge,
  startHostToolsBridge,
  startHttpHostToolsBridge,
  supportsHttpMcpHostTools,
} from './mcp.js';
import { CLAUDE_CODE_CLIENT_NAME } from './mcp-tool-economy.js';
import { outputLimitStop } from './output-limit.js';
import { isTerminalOarAppendError, OarStreamRecordPump } from './record-pump.js';
import {
  type McpStartupStatus,
  mcpStartupOf,
  observeStalls,
  openVoyage,
  type RawEvent,
  type Session,
  type VoyageRecorder,
} from './runtimes.js';
import { oarWorkerSessionOptions } from './session-options.js';
import { CAIRN_BUILTIN_SKILL_INSTRUCTIONS } from './skills/index.js';
import { type LazyStdioMcp, lazyStdioMcp } from './stdio-mcp-proxy.js';
import {
  classifyOarFailureClass,
  mapOarRawEvent,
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

  const enqueueParts = (parts: readonly OarStreamRecordPart[]): void => {
    // Once the pump hits a terminal append error (e.g. 409/404), the epoch is closed and must not
    // accept further records or advance sequence numbers.
    if (pump?.failure !== undefined) return;
    // The lifecycle stamps epoch/globalSeq while active; records that trail a disposal still
    // go straight to the pump so nothing accepted by the server is dropped.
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
            signalRuntimeTerminal({ status: 'completed' });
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
      if (stopTaskRequestIds.has(record.requestId)) return;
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
    const expired = new Promise<null>((resolve) => {
      resolveWarmExpired = () => resolve(null);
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
    await reportStatusWithRetry(
      options.reportStatus,
      {
        sessionId: input.sessionId,
        status: 'warm_idle',
        runEpoch: warming.runEpoch,
        runtimeSessionId: liveSession.id,
      },
      options,
    );
    options.control?.setWarmIdle(true);
    warmHolding = true;
    try {
      const stopped = (options.control?.terminal ?? new Promise<never>(() => {})).then(() => null);
      const ended = Promise.race([expired, stopped]);
      // The keepalive may have expired, or the host stopped the worker, while the status reports
      // were in flight: a queued input must not reopen a lifecycle that is already disposed.
      const settled = () =>
        warming.phase !== 'warm_idle' ||
        options.control?.terminalState !== undefined ||
        options.control?.warmForbidden === true;
      if (settled()) return null;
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
      ...(owner !== undefined ? { allocateOarSeq: () => owner.takeOarSeq() } : {}),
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
    const installation = await client.probeInstallation();
    if (installation.kind !== 'available') {
      throw new Error(unavailableInstallationMessage(installation, runtime));
    }
    const mcpServers = buildCredentialFreeMcpServers(options.mcpServers ?? []);
    const bridgeOptions = options.hostToolsBridge;
    if (bridgeOptions !== undefined) {
      const live: OarWorkerHostToolsLive = {
        runEpoch: () => lifecycle?.runEpoch ?? input.runEpoch,
        isClosed: () => options.control?.closed === true,
        onSessionClosed: () => {
          void options.control?.stopClosed();
        },
        onDispose: (cleanup) => {
          hostToolsCleanups.push(cleanup);
        },
      };
      const baseTools =
        (await bridgeOptions.createTools?.(resolvedInput, live)) ?? bridgeOptions.tools ?? [];
      const stdioSpecs =
        options.resolveStdioMcpServers !== undefined
          ? await options.resolveStdioMcpServers({
              sessionId: resolvedInput.sessionId,
              runEpoch: resolvedInput.runEpoch,
            })
          : [];
      const rawRuntimeKey =
        runtime === 'acp' && typeof resolvedInput.model === 'string'
          ? (resolvedInput.model.split('/')[0] ?? '')
          : runtime;
      const toolCallBudgetMs = acpToolCallBudgetMs(rawRuntimeKey);
      const allowedStdioSpecs = filterConflictingStdioMcpServers(baseTools, stdioSpecs);
      stdioMcpServers.push(
        ...allowedStdioSpecs.map((spec) =>
          lazyStdioMcp(spec, toolCallBudgetMs !== null ? { callTimeoutMs: toolCallBudgetMs } : {}),
        ),
      );
      const extraTools = stdioMcpServers.flatMap((server) => server.tools);
      const hostTools = extraTools.length > 0 ? [...baseTools, ...extraTools] : baseTools;
      const bridgeInstructions =
        bridgeOptions.instructions ??
        `${CAIRN_BUILTIN_SKILL_INSTRUCTIONS}\n\n${CAIRN_WORKER_DELIVERY_INSTRUCTIONS}`;
      const bridgeAcl =
        input.secretNames !== undefined
          ? { acl: { allowedSecretNames: new Set(input.secretNames) } }
          : {};
      if (supportsHttpMcpHostTools(runtime) && bridgeOptions.forceStdioBridge !== true) {
        const httpBridge = await startHttpHostToolsBridge({
          tools: hostTools,
          instructions: bridgeInstructions,
          clientName: runtime === 'claude' ? CLAUDE_CODE_CLIENT_NAME : undefined,
          ...bridgeAcl,
          ...(toolCallBudgetMs !== null ? { toolCallBudgetMs } : {}),
          ...(bridgeOptions.serverName !== undefined
            ? { serverName: bridgeOptions.serverName }
            : {}),
        });
        hostToolsBridge = httpBridge;
        mcpServers.push(httpBridge.server);
      } else {
        const unixBridge = await startHostToolsBridge({
          directory: bridgeOptions.directory,
          sessionId: input.sessionId,
          tools: hostTools,
          instructions: bridgeInstructions,
          ...bridgeAcl,
          ...(toolCallBudgetMs !== null ? { toolCallBudgetMs } : {}),
          ...(bridgeOptions.serverName !== undefined
            ? { serverName: bridgeOptions.serverName }
            : {}),
        });
        hostToolsBridge = unixBridge;
        mcpServers.push(
          buildHostToolsBridgeMcpServer({
            runnerCommand: bridgeOptions.runnerCommand,
            ...(bridgeOptions.runnerArgs !== undefined
              ? { runnerArgs: bridgeOptions.runnerArgs }
              : {}),
            socketPath: unixBridge.socketPath,
            ...(bridgeOptions.serverName !== undefined ? { name: bridgeOptions.serverName } : {}),
          }),
        );
      }
      const bridge = hostToolsBridge;
      const uncataloged = stdioMcpServers.filter((server) => server.tools.length === 0);
      if (uncataloged.length > 0) {
        void Promise.allSettled(uncataloged.map((server) => server.discover())).then((results) => {
          const failed = new Map<string, McpStartupStatus>();
          const discovered: HostToolDefinition[] = [];
          results.forEach((result, index) => {
            if (result.status === 'fulfilled') discovered.push(...result.value);
            else failed.set(uncataloged[index]?.slug ?? 'unknown', 'failed');
          });
          if (failed.size > 0) options.onMcpStartupFailure?.(failed);
          if (discovered.length > 0) {
            void bridge.setTools([...hostTools, ...discovered]).catch(() => {});
          }
        });
      }
    }
    const runtimeEnv =
      options.resolveRuntimeEnv !== undefined
        ? await options.resolveRuntimeEnv({
            runtime,
            accountId: resolvedInput.accountId,
            sessionId: resolvedInput.sessionId,
            runEpoch: resolvedInput.runEpoch,
            ...(resolvedInput.env !== undefined ? { dispatchedEnv: resolvedInput.env } : {}),
          })
        : undefined;
    const mergedEnv =
      resolvedInput.env !== undefined || runtimeEnv !== undefined
        ? { ...resolvedInput.env, ...runtimeEnv }
        : undefined;
    const isVerifierRole = resolvedInput.role === 'verifier';
    const verifierPlan = isVerifierRole
      ? verifierDisallowedToolsForRuntime(
          runtime,
          resolvedInput.disallowedTools,
          options.createClient === undefined,
        )
      : undefined;
    if (verifierPlan?.preDroppedReason !== undefined) {
      openDropParts.push({
        at: Date.now(),
        kind: 'lifecycle',
        payload: {
          event: 'session_option_unsupported',
          option: 'disallowedTools',
          reason: verifierPlan.preDroppedReason,
        },
      });
    }
    const verifierDisallowed = isVerifierRole
      ? verifierPlan?.disallowedTools
      : resolvedInput.disallowedTools;
    const { disallowedTools: _rawDisallowedTools, ...resolvedWithoutDisallowed } = resolvedInput;
    const sessionOptions = oarWorkerSessionOptions(
      {
        ...resolvedWithoutDisallowed,
        ...(verifierDisallowed !== undefined ? { disallowedTools: verifierDisallowed } : {}),
        runtime,
        ...(mergedEnv !== undefined ? { env: mergedEnv } : {}),
        onOpenStep: (step) => {
          openDropParts.push({
            at: Date.now(),
            kind: 'lifecycle',
            payload: {
              event: 'open_step',
              seq: step.seq,
              method: step.method,
              durationMs: step.durationMs,
              outcome: step.outcome,
              ...(step.timeoutMs !== undefined ? { timeoutMs: step.timeoutMs } : {}),
              ...(step.errorClass !== undefined ? { errorClass: step.errorClass } : {}),
              ...(step.rpcMs !== undefined ? { rpcMs: step.rpcMs } : {}),
              ...(step.confirmationMs !== undefined ? { confirmationMs: step.confirmationMs } : {}),
            },
          });
          options.onOpenStep?.(step);
        },
      },
      mcpServers,
    );
    if (sessionOptions.serviceTier !== undefined) {
      openDropParts.push({
        at: Date.now(),
        kind: 'lifecycle',
        payload: {
          event: 'service_tier_configured',
          serviceTier: sessionOptions.serviceTier,
          fastMode: isFastModeServiceTier(sessionOptions.serviceTier),
          ...(resolvedInput.model !== undefined ? { model: resolvedInput.model } : {}),
        },
      });
    }
    // Bind the opened runtime to the 3-stage lifecycle. Without a persisted snapshot this is a
    // fresh epoch-1 worker; with one it restores the epoch/watermark and re-enters rather than
    // cold-starting. The opened session is authoritative only when it carries the persisted id.
    let resumedSession: OarRuntimeSession | undefined;
    const binding = options.lifecycle;
    // The adapter-level reopen/state lookup are context-bound; strip them before handing the
    // remaining options to the low-level lifecycle binder.
    const { reopenSession, stateForSession, unackedBufferFor, unackedSpoolFor, ...bindingOptions } =
      binding ?? {};
    // A daemon-wide adapter restores each session from its own durable snapshot; an explicit
    // `persistedState` still wins for callers that inject one directly.
    const persistedState = binding?.persistedState ?? stateForSession?.(input.sessionId);
    // Only the server allocates epochs. Adopt the dispatched epoch; a restored snapshot only
    // keeps its oarSeq high-water mark when it describes that same epoch. A new epoch starts
    // its epoch-local sequence at zero.
    const initialEpoch = binding?.initialEpoch ?? input.runEpoch;
    const restoresSameEpoch =
      persistedState !== undefined && persistedState.runEpoch === initialEpoch;
    const restoredUnacked =
      binding?.unackedBuffer ??
      (unackedBufferFor?.(input.sessionId) ?? []).filter(
        (record) => record.runEpoch === initialEpoch,
      );

    const isNewEpochAfterDisposed =
      persistedState !== undefined &&
      (persistedState.phase === 'disposed' || persistedState.cleanupPending === true) &&
      initialEpoch > persistedState.runEpoch;

    const canDirectResumeDisposed =
      isNewEpochAfterDisposed &&
      persistedState.nativeSessionId !== '' &&
      reopenSession !== undefined;

    let preCleanedDisposedDescendants = false;
    if (
      isNewEpochAfterDisposed &&
      persistedState.cleanupPending !== false &&
      persistedState.nativeSessionId !== ''
    ) {
      await bindingOptions.cleanupDescendants?.(persistedState.nativeSessionId);
      preCleanedDisposedDescendants = true;
    }

    const openRetryOptions: TransientOpenRetryOptions = {
      ...(options.retryBaseMs !== undefined ? { retryBaseMs: options.retryBaseMs } : {}),
      ...(options.retryMaxMs !== undefined ? { retryMaxMs: options.retryMaxMs } : {}),
      ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
      isAborted: () => options.control?.terminalState !== undefined,
    };
    let directResumed = false;
    let coldFallbackForNewEpoch = false;
    if (canDirectResumeDisposed) {
      try {
        openedSession = await retryTransientRuntimeOpen(
          () =>
            reopenSession(persistedState.nativeSessionId, {
              client,
              installation,
              sessionOptions,
              input,
            }),
          openRetryOptions,
        );
        resumedSession = openedSession;
        directResumed = true;
      } catch (resumeError) {
        const classified = classifyOarSessionError(resumeError);
        if (!classified.recoverableByColdOpen) {
          throw resumeError;
        }
        // Native transcript may be missing/archived/wrong-cwd; record structured reason and cold-open.
        openDropParts.push({
          at: Date.now(),
          kind: 'lifecycle',
          payload: {
            event: 'resume_fallback',
            code: classified.code,
            ...(classified.reason !== undefined ? { reason: classified.reason } : {}),
            message: classified.message,
          },
        });
        openedSession = await openOarRuntimeSession(
          client,
          installation,
          sessionOptions,
          (parts) => {
            openDropParts.push(...parts);
            for (const part of parts) {
              if ((part.payload as { option?: unknown }).option === 'disallowedTools') {
                delete (sessionOptions as { disallowedTools?: unknown }).disallowedTools;
              }
            }
          },
          { allowRefusedDisallowedTools: isVerifierRole, retry: openRetryOptions },
        );
        coldFallbackForNewEpoch = true;
      }
    } else {
      openedSession = await openOarRuntimeSession(
        client,
        installation,
        sessionOptions,
        (parts) => {
          openDropParts.push(...parts);
          for (const part of parts) {
            if ((part.payload as { option?: unknown }).option === 'disallowedTools') {
              delete (sessionOptions as { disallowedTools?: unknown }).disallowedTools;
            }
          }
        },
        { allowRefusedDisallowedTools: isVerifierRole, retry: openRetryOptions },
      );
      if (isNewEpochAfterDisposed && reopenSession === undefined) {
        coldFallbackForNewEpoch = true;
      }
    }

    lifecycle = createOarWorkerLifecycle(openedSession, {
      ...bindingOptions,
      onTransition: (transition) => {
        bindingOptions.onTransition?.(transition);
        if (transition.to === 'disposed') resolveWarmExpired();
      },
      ...(persistedState !== undefined ? { persistedState } : {}),
      ...(coldFallbackForNewEpoch ? { initialNativeSessionId: openedSession.id } : {}),
      ...(preCleanedDisposedDescendants || directResumed || coldFallbackForNewEpoch
        ? { initialCleanupPending: false }
        : {}),
      ...(restoredUnacked.length > 0 ? { unackedBuffer: restoredUnacked } : {}),
      ...(unackedSpoolFor !== undefined ? { unackedSpool: unackedSpoolFor(input.sessionId) } : {}),
      ...(persistedState !== undefined
        ? { initialNextOarSeq: restoresSameEpoch ? persistedState.nextOarSeq : 0 }
        : {}),
      ...(initialEpoch !== undefined ? { initialEpoch } : {}),
      sessionId: input.sessionId,
      ...(reopenSession !== undefined
        ? {
            reopenSession: async (nativeSessionId: string) => {
              const resumed = await retryTransientRuntimeOpen(
                () =>
                  reopenSession(nativeSessionId, {
                    client,
                    installation,
                    sessionOptions,
                    input,
                  }),
                openRetryOptions,
              );
              resumedSession = resumed;
              return resumed;
            },
          }
        : {}),
    });

    currentSession = openedSession;
    if (lifecycle.phase === 'warm_idle') {
      // A warm-idle follow-up reuses the live session: no cold start and no epoch bump.
      lifecycle.reuse();
    } else if (lifecycle.phase === 'disposed') {
      // Restart re-entry resumes the persisted native session at the dispatched epoch.
      // When we direct-resumed or cold-opened a new-epoch fallback above, pass the already-opened
      // handle so lifecycle.resume() adopts it without reopening a second time.
      const resumeHandle =
        directResumed || coldFallbackForNewEpoch
          ? oarWorkerSessionHandle(openedSession)
          : lifecycle.nativeSessionId === openedSession.id
            ? oarWorkerSessionHandle(openedSession)
            : undefined;
      await lifecycle.resume(resumeHandle);
      currentSession = resumedSession ?? (resumeHandle !== undefined ? openedSession : undefined);
      if (currentSession === undefined) {
        throw new Error('the worker lifecycle resumed without a runtime session');
      }
      if (currentSession !== openedSession) {
        // A cold-open that does not carry the persisted id is a throwaway bootstrap session.
        await runBestEffort('dispose bootstrap session', () => openedSession?.dispose());
      }
    }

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

    const reportedMcpFailures = new Map<string, McpStartupStatus>();
    const observeMcpStartup = (record: RawEvent): void => {
      if (record.kind !== 'frame' || record.agentPath.length > 0) return;
      if (!record.body.events.some((event) => event.kind === 'mcp_server_startup')) return;
      const statuses = mcpStartupOf([record], session.id);
      const newlyFailed = new Map<string, McpStartupStatus>();
      for (const [server, status] of statuses) {
        if (status !== 'failed' && status !== 'cancelled') continue;
        if (reportedMcpFailures.get(server) === status) continue;
        reportedMcpFailures.set(server, status);
        newlyFailed.set(server, status);
        enqueueParts([
          {
            at: Date.now(),
            kind: 'lifecycle',
            payload: {
              event: 'mcp_startup_failed',
              server,
              status,
            },
          },
        ]);
      }
      if (newlyFailed.size > 0) {
        options.onMcpStartupFailure?.(newlyFailed);
      }
    };

    const stallAfterMs = options.stallAfterMs ?? DEFAULT_OAR_STALL_AFTER_MS;
    if (session.streamParts !== undefined) {
      unsubscribe = session.streamParts((parts, terminal) => {
        try {
          enqueueParts(parts);
          const controlTerminal = options.control?.terminalState;
          if (controlTerminal !== undefined) signalRuntimeTerminal(controlTerminal);
          else if (terminal !== undefined) signalRuntimeTerminal(terminal);
        } catch (error) {
          pump?.fail(error);
        }
      });
    } else {
      const fanOutObservers = new Set<(record: RawEvent) => void>();
      const unused = (): never => {
        throw new Error('observeStalls only reads rawEvents');
      };
      const stallSessionProxy: Session = {
        id: session.id,
        placement: null,
        capabilities: {
          queue: { durable: false },
          attribution: 'none',
          images: false,
        },
        prompt: unused,
        queue: unused,
        abort: unused,
        events: unused,
        model: unused,
        effort: unused,
        serviceTier: unused,
        usage: unused,
        contextUsage: unused,
        status: unused,
        steerOrQueue: unused,
        deliver: unused,
        records: () => [],
        graph: () => ({ nodes: [], edges: [] }),
        dispose: async () => {},
        rawEvents(observer: (record: RawEvent) => void): () => void {
          fanOutObservers.add(observer);
          return () => {
            fanOutObservers.delete(observer);
          };
        },
      };
      const unsubscribeStalls =
        stallAfterMs > 0 && Number.isFinite(stallAfterMs)
          ? observeStalls(stallSessionProxy, {
              stallAfterMs,
              onStall: (info) => {
                enqueueParts([
                  {
                    at: Date.now(),
                    kind: 'lifecycle',
                    payload: {
                      event: 'session_stalled',
                      sinceSeq: info.sinceSeq,
                      silentForMs: info.silentForMs,
                      lastRecordKind: info.lastRecordKind,
                    },
                  },
                ]);
                options.onStall?.(info);
              },
            })
          : undefined;
      const explicitVoyagePath = options.voyagePath?.trim();
      const envVoyageDir = process.env.CAIRN_VOYAGE_DIR?.trim();
      const resolvedVoyagePath =
        explicitVoyagePath && explicitVoyagePath.length > 0
          ? explicitVoyagePath
          : envVoyageDir && envVoyageDir.length > 0
            ? join(envVoyageDir, `${input.sessionId.replace(/[^a-zA-Z0-9._-]/g, '_')}.voyage.jsonl`)
            : undefined;
      if (resolvedVoyagePath !== undefined) {
        try {
          mkdirSync(dirname(resolvedVoyagePath), { recursive: true });
          voyageRecorder = openVoyage(resolvedVoyagePath, {
            runtime,
            ...(input.model !== undefined ? { model: input.model } : {}),
            cwd: input.cwd ?? process.cwd(),
            sessionId: input.sessionId,
            startedAt: Date.now(),
            recorder: 'cairn-oar-worker',
          });
        } catch {
          voyageRecorder = undefined;
        }
      }
      const unsubscribeRaw = session.rawEvents(
        (record) => {
          try {
            voyageRecorder?.record(record);
            observeMcpStartup(record);
            try {
              options.onRawEvent?.(record);
            } catch {
              // Passive raw-event observers must never disrupt the session stream.
            }
            for (const observer of fanOutObservers) {
              observer(record);
            }
            const mapped = mapOarRawEvent(record);
            enqueueParts(mapped);
            observeTerminal(record);
          } catch (error) {
            pump?.fail(error);
          }
        },
        { sessionId: session.id, afterSeq: -1 },
      );
      unsubscribe = () => {
        unsubscribeStalls?.();
        unsubscribeRaw();
      };
    }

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
      const promptOutcome = await raceTerminal(
        session.prompt(input.prompt, promptOptions),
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
          code: 'runtime_exit',
          failure: classifyOarFailureClass({ code: 'runtime_exit', reason: redacted }),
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
