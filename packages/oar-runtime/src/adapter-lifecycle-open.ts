import { UnsupportedOptionError } from '@botiverse/oar';
import { isFastModeServiceTier } from '@cairn/shared';
import { runBestEffort } from './adapter-cleanup.js';
import {
  createOarWorkerLifecycle,
  type OarRuntimeClient,
  type OarRuntimeSession,
  oarWorkerSessionHandle,
} from './adapter-control.js';
import {
  classifyOarSessionError,
  type OarWorkerAdapterOptions,
  type OarWorkerRunInput,
  OPTIONAL_REFUSABLE_OPTIONS,
  openOarRuntimeSession,
  retryTransientRuntimeOpen,
  type TransientOpenRetryOptions,
  verifierDisallowedToolsForRuntime,
} from './adapter-helpers.js';
import type { OarWorkerLifecycle } from './lifecycle.js';
import type { HostToolsBridge, HttpHostToolsBridge } from './mcp.js';
import {
  ownedDisallowedToolsForRuntime,
  ownedPromptGuidanceForRuntime,
} from './owned-capabilities.js';
import type { McpServer } from './runtimes.js';
import { oarWorkerSessionOptions } from './session-options.js';
import type { OarStreamRecordPart } from './stream-mapper.js';

export type OarResumeDisposition = 'direct-resumed' | 'cold-fallback' | 'fresh';

export async function openAndBindAdapterLifecycle(params: {
  readonly runtime: NonNullable<OarWorkerRunInput['runtime']>;
  readonly client: OarRuntimeClient;
  readonly installation: Extract<
    Awaited<ReturnType<OarRuntimeClient['probeInstallation']>>,
    { readonly kind: 'available' }
  >;
  readonly resolvedInput: OarWorkerRunInput & { readonly cwd: string };
  readonly rawInput: OarWorkerRunInput;
  readonly options: OarWorkerAdapterOptions;
  readonly mcpServers: readonly McpServer[];
  readonly hasDeferredMcpTools?: boolean;
  readonly hostToolsBridge?: HostToolsBridge | HttpHostToolsBridge | undefined;
  readonly enforceHostToolsReadiness?: boolean;
  readonly openDropParts: OarStreamRecordPart[];
  readonly onWarmDisposed: () => void;
  readonly onOpenedSession: (session: OarRuntimeSession) => void;
  readonly onLifecycle: (lifecycle: OarWorkerLifecycle) => void;
  readonly onCurrentSession: (session: OarRuntimeSession) => void;
}): Promise<{
  readonly lifecycle: OarWorkerLifecycle;
  readonly session: OarRuntimeSession;
  readonly resumeDisposition: OarResumeDisposition;
}> {
  const {
    runtime,
    client,
    installation,
    resolvedInput,
    rawInput,
    options,
    mcpServers,
    hasDeferredMcpTools,
    openDropParts,
    onWarmDisposed,
    onOpenedSession,
    onLifecycle,
    onCurrentSession,
  } = params;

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
  const useBuiltInRuntime = options.createClient === undefined;
  const isVerifierRole = resolvedInput.role === 'verifier';
  const verifierPlan = isVerifierRole
    ? verifierDisallowedToolsForRuntime(runtime, resolvedInput.disallowedTools, useBuiltInRuntime)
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
  const baseDisallowed = isVerifierRole
    ? verifierPlan?.disallowedTools
    : resolvedInput.disallowedTools;
  const effectiveDisallowed =
    isVerifierRole && verifierPlan?.preDroppedReason !== undefined
      ? undefined
      : ownedDisallowedToolsForRuntime(runtime, baseDisallowed, useBuiltInRuntime);
  const allowRefusedDisallowedTools =
    isVerifierRole ||
    (useBuiltInRuntime &&
      resolvedInput.disallowedTools === undefined &&
      effectiveDisallowed !== undefined);
  const ownedPromptGuidance = ownedPromptGuidanceForRuntime(
    runtime,
    resolvedInput.appendSystemPrompt,
    useBuiltInRuntime,
  );
  const { disallowedTools: _rawDisallowedTools, ...resolvedWithoutDisallowed } = resolvedInput;
  const sessionOptions = oarWorkerSessionOptions(
    {
      ...resolvedWithoutDisallowed,
      ...(ownedPromptGuidance !== undefined ? { ownedPromptGuidance } : {}),
      ...(effectiveDisallowed !== undefined ? { disallowedTools: effectiveDisallowed } : {}),
      runtime,
      ...(hasDeferredMcpTools !== undefined ? { hasDeferredMcpTools } : {}),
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

  let resumedSession: OarRuntimeSession | undefined;
  const binding = options.lifecycle;
  const { reopenSession, stateForSession, unackedBufferFor, unackedSpoolFor, ...bindingOptions } =
    binding ?? {};
  const persistedState = binding?.persistedState ?? stateForSession?.(rawInput.sessionId);
  const initialEpoch = binding?.initialEpoch ?? rawInput.runEpoch;
  const restoresSameEpoch =
    persistedState !== undefined && persistedState.runEpoch === initialEpoch;
  const restoredUnacked =
    binding?.unackedBuffer ??
    (unackedBufferFor?.(rawInput.sessionId) ?? []).filter(
      (record) => record.runEpoch === initialEpoch,
    );
  const isNewEpochAfterDisposed =
    persistedState !== undefined &&
    (persistedState.phase === 'disposed' || persistedState.cleanupPending === true) &&
    initialEpoch > persistedState.runEpoch;
  const currentAccountId = rawInput.accountId ?? null;
  const persistedContextMatches =
    persistedState !== undefined &&
    (persistedState.runtime === undefined || persistedState.runtime === runtime) &&
    (persistedState.accountId === undefined || persistedState.accountId === currentAccountId);
  const canDirectResumeDisposed =
    isNewEpochAfterDisposed &&
    persistedContextMatches &&
    persistedState.nativeSessionId !== '' &&
    reopenSession !== undefined;
  const reopenWithOptionStrip = async (nativeSessionId: string): Promise<OarRuntimeSession> => {
    if (reopenSession === undefined) {
      throw new Error('reopenSession is unavailable');
    }
    let currentOptions = sessionOptions;
    for (;;) {
      try {
        return await retryTransientRuntimeOpen(
          () =>
            reopenSession(nativeSessionId, {
              client,
              installation,
              sessionOptions: currentOptions,
              input: rawInput,
              onLifecycleDrop: (parts) => {
                openDropParts.push(...parts);
              },
              allowRefusedDisallowedTools,
              retry: openRetryOptions,
            }),
          openRetryOptions,
        );
      } catch (error) {
        if (!(error instanceof UnsupportedOptionError)) throw error;
        const option = error.option;
        const isRefusable =
          OPTIONAL_REFUSABLE_OPTIONS.has(option) ||
          (allowRefusedDisallowedTools && option === 'disallowedTools');
        if (!isRefusable || !(option in currentOptions)) {
          throw error;
        }
        openDropParts.push({
          at: Date.now(),
          kind: 'lifecycle',
          payload: {
            event:
              option === 'appendSystemPrompt'
                ? 'append_system_prompt_unsupported'
                : 'session_option_unsupported',
            option,
            reason: error.message,
          },
        });
        const { [option as keyof typeof currentOptions]: _dropped, ...rest } = currentOptions;
        currentOptions = rest as typeof currentOptions;
      }
    }
  };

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
  const openWithFallback = () =>
    openOarRuntimeSession(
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
      { allowRefusedDisallowedTools, retry: openRetryOptions },
    );

  const hostToolsBridge = params.hostToolsBridge;
  const shouldVerifyHostToolsReadiness =
    params.enforceHostToolsReadiness ??
    (useBuiltInRuntime && runtime === 'antigravity' && hostToolsBridge?.readiness !== undefined);
  const acquireSessionOnce = async (): Promise<{
    readonly session: OarRuntimeSession;
    readonly directResumed: boolean;
    readonly coldFallbackForNewEpoch: boolean;
    readonly openedAt: number;
  }> => {
    hostToolsBridge?.resetReadiness?.();
    let candidate: OarRuntimeSession;
    let isDirect = false;
    let isColdFallback = false;
    if (canDirectResumeDisposed) {
      try {
        candidate = await reopenWithOptionStrip(persistedState.nativeSessionId);
        resumedSession = candidate;
        isDirect = true;
      } catch (resumeError) {
        const classified = classifyOarSessionError(resumeError);
        if (!classified.recoverableByColdOpen) {
          throw resumeError;
        }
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
        candidate = await openWithFallback();
        isColdFallback = true;
      }
    } else {
      candidate = await openWithFallback();
      if (isNewEpochAfterDisposed && (reopenSession === undefined || !persistedContextMatches)) {
        isColdFallback = true;
      }
    }
    return {
      session: candidate,
      directResumed: isDirect,
      coldFallbackForNewEpoch: isColdFallback,
      openedAt: Date.now(),
    };
  };

  let attemptResult = await acquireSessionOnce();
  if (shouldVerifyHostToolsReadiness && hostToolsBridge?.readiness !== undefined) {
    const firstSnap = hostToolsBridge.readiness();
    const firstReady =
      firstSnap.toolsListedAt !== null && firstSnap.toolsListedAt <= attemptResult.openedAt;
    if (!firstReady) {
      openDropParts.push({
        at: Date.now(),
        kind: 'lifecycle',
        payload: {
          event: 'host_tools_readiness_retry',
          runtime,
          attempt: 1,
          toolsListedAt: firstSnap.toolsListedAt,
          openedAt: attemptResult.openedAt,
        },
      });
      await runBestEffort('dispose unready session', () => attemptResult.session.dispose());
      attemptResult = await acquireSessionOnce();
      const secondSnap = hostToolsBridge.readiness();
      const secondReady =
        secondSnap.toolsListedAt !== null && secondSnap.toolsListedAt <= attemptResult.openedAt;
      if (!secondReady) {
        await runBestEffort('dispose unready retry session', () => attemptResult.session.dispose());
        openDropParts.push({
          at: Date.now(),
          kind: 'lifecycle',
          payload: {
            event: 'host_tools_unavailable',
            runtime,
            attempts: 2,
            toolsListedAt: secondSnap.toolsListedAt,
            openedAt: attemptResult.openedAt,
          },
        });
        throw new Error(
          'host_tools_unavailable: MCP tools/list did not complete before session open resolved after retry',
        );
      }
    }
  }
  const openedSession = attemptResult.session;
  const directResumed = attemptResult.directResumed;
  const coldFallbackForNewEpoch = attemptResult.coldFallbackForNewEpoch;
  onOpenedSession(openedSession);

  const lifecycle = createOarWorkerLifecycle(openedSession, {
    ...bindingOptions,
    onTransition: (transition) => {
      bindingOptions.onTransition?.(transition);
      if (transition.to === 'disposed') onWarmDisposed();
    },
    ...(persistedState !== undefined ? { persistedState } : {}),
    ...(coldFallbackForNewEpoch ? { initialNativeSessionId: openedSession.id } : {}),
    ...(preCleanedDisposedDescendants || directResumed || coldFallbackForNewEpoch
      ? { initialCleanupPending: false }
      : {}),
    ...(restoredUnacked.length > 0 ? { unackedBuffer: restoredUnacked } : {}),
    ...(unackedSpoolFor !== undefined ? { unackedSpool: unackedSpoolFor(rawInput.sessionId) } : {}),
    initialNextOarSeq: Math.max(
      options.initialNextOarSeq ?? 0,
      restoresSameEpoch ? persistedState.nextOarSeq : 0,
    ),
    ...(initialEpoch !== undefined ? { initialEpoch } : {}),
    sessionId: rawInput.sessionId,
    runtime,
    accountId: currentAccountId,
    ...(reopenSession !== undefined
      ? {
          reopenSession: async (nativeSessionId: string) => {
            const resumed = await reopenWithOptionStrip(nativeSessionId);
            resumedSession = resumed;
            return resumed;
          },
        }
      : {}),
  });
  onLifecycle(lifecycle);

  let currentSession: OarRuntimeSession | undefined = openedSession;
  onCurrentSession(currentSession);
  if (lifecycle.phase === 'warm_idle') {
    lifecycle.reuse();
  } else if (lifecycle.phase === 'disposed') {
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
    onCurrentSession(currentSession);
    if (currentSession !== openedSession) {
      await runBestEffort('dispose bootstrap session', () => openedSession.dispose());
    }
  }

  const resumeDisposition: OarResumeDisposition = directResumed
    ? 'direct-resumed'
    : coldFallbackForNewEpoch
      ? 'cold-fallback'
      : 'fresh';
  return { lifecycle, session: currentSession, resumeDisposition };
}
