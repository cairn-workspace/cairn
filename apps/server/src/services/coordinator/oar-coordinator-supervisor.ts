import type {
  AnswerQuestionOutcome,
  ContextBreakdown,
  ModelRequest,
  OarSessionForkResult,
  SideQuestionResult,
  UserQuestionAnswer,
} from '@cairn/oar-runtime';
import { and, eq } from 'drizzle-orm';
import { session } from '../../db/schema.js';
import { nowMs } from '../../lib/ids.js';
import { createSubdirAgentsSessionTracker } from '../../memory/subdir-agents-lazyload.js';
import type { ShadowCompactionInspection } from '../../runtime/conversations/shadow-compaction.js';
import type { OarOneShotOutput, OarOneShotRequest } from './coordinator-oneshot.js';
import {
  type CoordinatorHarnessRuntime,
  createCoordinatorLifecycleStore,
  createCoordinatorRuntimeRegistry,
} from './oar-coordinator-runtime.js';
import {
  applyReadyShadowSwap,
  compactThread,
  shadowCompactionState,
  startShadowCompaction,
} from './oar-coordinator-supervisor/compaction.js';
import {
  clearIdleEvictionTimer,
  evictIdleSessions,
  startIdleEvictionTimer,
  touchManagedSessionActivity,
} from './oar-coordinator-supervisor/idle-eviction.js';
import { noteModelPicked } from './oar-coordinator-supervisor/model-change-summary.js';
import { defaultAppendSystemPromptLoader } from './oar-coordinator-supervisor/prompts.js';
import { runStandaloneOarOneShot } from './oar-coordinator-supervisor/scratch-session.js';
import {
  checkReadiness,
  clearBackgroundCompactionTimer,
  disposeAll,
  disposeThreadSession,
  ensureManagedSession,
} from './oar-coordinator-supervisor/session-lifecycle.js';
import {
  answerNativeQuestion,
  askSideQuestion,
  contextBreakdown,
  deliverPendingSteers,
  drainQueue,
  forkThreadSession,
  harnessReport,
  lastModelRequest,
  stopTurn,
  withdrawQueuedInput,
} from './oar-coordinator-supervisor/steer.js';
import { executeTurn } from './oar-coordinator-supervisor/turn-execution.js';
import type {
  CoordinatorCompactionRecord,
  CoordinatorHarnessReport,
  CoordinatorSessionInput,
  CoordinatorTurnInput,
  CoordinatorTurnResult,
  OarCoordinatorSupervisorDeps,
  SupervisorState,
} from './oar-coordinator-supervisor/types.js';
import { PromptReanchorTracker } from './prompt-split.js';
import {
  createTtftMetricsTracker,
  summarizeChiefTurnUsageTtft,
  type TtftMetricsSummary,
} from './ttft-metrics.js';

export type {
  AppendSystemPromptLoader,
  CoordinatorCompactionRecord,
  CoordinatorHarnessReport,
  CoordinatorTurnInput,
  CoordinatorTurnKind,
  CoordinatorTurnResult,
  OarCoordinatorSupervisorDeps,
} from './oar-coordinator-supervisor/types.js';

export class OarCoordinatorSupervisor {
  private readonly state: SupervisorState;

  constructor(deps: OarCoordinatorSupervisorDeps) {
    this.state = {
      deps,
      registry:
        deps.registry ??
        createCoordinatorRuntimeRegistry({
          ...(deps.dataDir !== undefined ? { dataDir: deps.dataDir } : {}),
        }),
      ttftMetrics: createTtftMetricsTracker(),
      lifecycleStore:
        deps.lifecycleStore ??
        createCoordinatorLifecycleStore({ db: deps.db, streamsDir: deps.streamsDir }),
      defaultRuntime: deps.defaultRuntime ?? 'pi',
      loadAppendSystemPrompt:
        deps.loadAppendSystemPrompt ??
        defaultAppendSystemPromptLoader(deps.db, deps.dataDir, deps.skillsDir),
      threads: new Map(),
      openingSessions: new Map(),
      openingTurns: new Map(),
      refreshingTools: new Map(),
      pendingDisposals: new Map(),
      modelChanges: new Map(),
      scratchSessions: new Set(),
      lastActiveBySession: new WeakMap(),
      idleEvictionTimer: null,
      reanchorTracker: new PromptReanchorTracker(),
      subdirAgentsTracker: createSubdirAgentsSessionTracker(),
      disposingAll: false,
      ops: {
        hasActiveTurn: (threadId) => this.hasActiveTurn(threadId),
        runTurn: (input) => this.runTurn(input),
        executeTurn: async (managed, input) => {
          touchManagedSessionActivity(this.state, managed);
          try {
            return await executeTurn(this.state, managed, input);
          } finally {
            touchManagedSessionActivity(this.state, managed);
          }
        },
        drainQueue: (managed) => drainQueue(this.state, managed),
        deliverPendingSteers: (threadId, stepId) =>
          deliverPendingSteers(this.state, threadId, stepId),
      },
    };
    startIdleEvictionTimer(this.state);
  }

  getTtftMetrics(): TtftMetricsSummary {
    return this.state.ttftMetrics.snapshot();
  }
  getPersistedTtftMetrics(options?: {
    readonly threadId?: string;
    readonly sinceMs?: number;
    readonly coldStepIds?: ReadonlySet<string>;
  }): TtftMetricsSummary {
    return summarizeChiefTurnUsageTtft(this.state.deps.db, options);
  }
  hasSession(threadId: string): boolean {
    if (this.state.threads.has(threadId)) return true;
    const row = this.state.deps.db
      .select({ id: session.id, status: session.status })
      .from(session)
      .where(and(eq(session.kind, 'coordinator'), eq(session.dispatchClientMessageId, threadId)))
      .get();
    return row !== undefined && row.status !== 'completed' && row.status !== 'failed';
  }
  hasWarmSession(threadId: string): boolean {
    return this.state.threads.has(threadId);
  }
  hasActiveTurn(threadId: string): boolean {
    if (this.state.openingTurns.has(threadId)) return true;
    const managed = this.state.threads.get(threadId);
    return managed?.inFlight !== null && managed?.inFlight !== undefined;
  }
  getThreadSessionId(threadId: string): string | undefined {
    const managed = this.state.threads.get(threadId);
    if (managed) return managed.sessionId;
    return this.state.deps.db
      .select({ id: session.id })
      .from(session)
      .where(and(eq(session.kind, 'coordinator'), eq(session.dispatchClientMessageId, threadId)))
      .get()?.id;
  }
  async checkReadiness(input: Parameters<typeof checkReadiness>[1]) {
    return checkReadiness(this.state, input);
  }

  noteModelPicked(from: CoordinatorSessionInput, to: CoordinatorSessionInput): void {
    noteModelPicked(this.state, from, to);
  }

  async prewarmThread(input: {
    readonly teamId: string;
    readonly threadId: string;
    readonly projectId?: string | null;
    readonly runtime?: CoordinatorHarnessRuntime;
    readonly provider?: string;
    readonly model?: string;
    readonly effort?: string;
    readonly cwd?: string;
  }): Promise<void> {
    if (
      this.state.disposingAll ||
      this.state.threads.has(input.threadId) ||
      this.state.openingSessions.has(input.threadId)
    ) {
      return;
    }
    const managed = await ensureManagedSession(this.state, input);
    touchManagedSessionActivity(this.state, managed);
  }

  /**
   * Run a Coordinator turn (user message, worker completion wake, ask_user follow-up,
   * or automation wake). Queues cleanly if a turn is already in flight on the thread.
   */

  async runTurn(input: CoordinatorTurnInput): Promise<CoordinatorTurnResult> {
    while (this.state.openingTurns.has(input.threadId)) {
      await this.state.openingTurns.get(input.threadId)?.done;
    }
    const existing = this.state.threads.get(input.threadId);
    if (existing && (existing.inFlight !== null || existing.processingQueue)) {
      return new Promise<CoordinatorTurnResult>((resolve, reject) => {
        existing.queue.push({
          id: input.messageId ?? `turn-${nowMs()}-${existing.queue.length}`,
          messageId: input.messageId,
          kind: input.kind,
          prompt: input.prompt,
          input,
          resolve,
          reject,
        });
      });
    }
    const openStartAt = Date.now();
    const wasWarm = this.state.threads.has(input.threadId);
    let resolveOpeningDone!: () => void;
    const openingDone = new Promise<void>((resolve) => {
      resolveOpeningDone = resolve;
    });
    const openingState: {
      readonly messageId: string | undefined;
      aborted: boolean;
      reason?: string;
      readonly done: Promise<void>;
      readonly resolveDone: () => void;
    } = {
      messageId: input.messageId,
      aborted: false,
      done: openingDone,
      resolveDone: resolveOpeningDone,
    };
    this.state.openingTurns.set(input.threadId, openingState);
    try {
      const managed = await ensureManagedSession(this.state, input);
      const sessionOpenMs = Math.max(0, Date.now() - openStartAt);
      if (openingState.aborted) {
        await disposeThreadSession(this.state, input.threadId);
        return {
          sessionId: managed.sessionId,
          runtimeSessionId: managed.live.runtimeSessionId,
          runEpoch: managed.live.runEpoch,
          status: 'aborted',
          assistantText: '',
          ...(openingState.reason !== undefined ? { error: openingState.reason } : {}),
        };
      }
      if (managed.inFlight === null && !managed.processingQueue) {
        applyReadyShadowSwap(this.state, managed);
      }
      if (managed.shadowCompactDue && managed.shadowCompaction === null) {
        clearBackgroundCompactionTimer(this.state, managed);
        managed.shadowCompactDue = false;
        startShadowCompaction(this.state, managed, 'context_threshold');
      } else if (
        managed.compactDue &&
        managed.shadowCompaction === null &&
        managed.inFlight === null &&
        !managed.processingQueue
      ) {
        clearBackgroundCompactionTimer(this.state, managed);
        managed.compactDue = false;
        await compactThread(this.state, input.threadId, 'context_threshold').catch(
          (error: unknown) => {
            this.state.deps.logger?.warn(
              { event: 'oar_coordinator_compaction_failed', threadId: input.threadId, error },
              'context-threshold compaction failed; continuing on the current session',
            );
          },
        );
        if (openingState.aborted) {
          await disposeThreadSession(this.state, input.threadId);
          return {
            sessionId: managed.sessionId,
            runtimeSessionId: managed.live.runtimeSessionId,
            runEpoch: managed.live.runEpoch,
            status: 'aborted',
            assistantText: '',
            ...(openingState.reason !== undefined ? { error: openingState.reason } : {}),
          };
        }
      }
      if (managed.inFlight !== null || managed.processingQueue) {
        if (this.state.openingTurns.get(input.threadId) === openingState) {
          this.state.openingTurns.delete(input.threadId);
          openingState.resolveDone();
        }
        return new Promise<CoordinatorTurnResult>((resolve, reject) => {
          managed.queue.push({
            id: input.messageId ?? `turn-${nowMs()}-${managed.queue.length}`,
            messageId: input.messageId,
            kind: input.kind,
            prompt: input.prompt,
            input,
            resolve,
            reject,
          });
        });
      }
      touchManagedSessionActivity(this.state, managed);
      try {
        return await executeTurn(this.state, managed, input, {
          coldOpen: !wasWarm,
          sessionOpenMs,
        });
      } finally {
        touchManagedSessionActivity(this.state, managed);
      }
    } finally {
      if (this.state.openingTurns.get(input.threadId) === openingState) {
        this.state.openingTurns.delete(input.threadId);
        openingState.resolveDone();
      }
    }
  }

  /**
   * Enqueue a turn without awaiting completion (useful for testing `withdraw` / `steer`
   * against a queued message while another turn is in flight).
   */

  enqueueTurn(input: CoordinatorTurnInput): Promise<CoordinatorTurnResult> {
    return this.runTurn(input);
  }

  /**
   * Snapshot the MEMORY.md entries that the freshly opened session's appendSystemPrompt
   * already contains, so later changes show up as a turn-tail delta instead of mutating
   * the cached prefix (eta#1259).
   */

  shadowCompactionState(threadId: string): ShadowCompactionInspection | null {
    return shadowCompactionState(this.state, threadId);
  }
  async compactThread(
    threadId: string,
    trigger: Parameters<typeof compactThread>[2],
  ): Promise<CoordinatorCompactionRecord> {
    return compactThread(this.state, threadId, trigger);
  }
  async contextBreakdown(threadId: string): Promise<ContextBreakdown | null> {
    return contextBreakdown(this.state, threadId);
  }
  async askSideQuestion(
    threadId: string,
    question: string,
    model?: string,
  ): Promise<SideQuestionResult> {
    return askSideQuestion(this.state, threadId, question, model);
  }
  async runOneShot(req: OarOneShotRequest): Promise<OarOneShotOutput | null> {
    return runStandaloneOarOneShot(this.state, req);
  }
  harnessReport(threadId: string): CoordinatorHarnessReport | null {
    return harnessReport(this.state, threadId);
  }
  async stopTurn(threadId: string, messageId?: string): Promise<{ delegated: boolean }> {
    return stopTurn(this.state, threadId, messageId);
  }
  async deliverPendingSteers(threadId: string, stepId: string): Promise<{ steered: boolean }> {
    return deliverPendingSteers(this.state, threadId, stepId);
  }
  async withdrawQueuedInput(threadId: string, clientMessageId: string) {
    return withdrawQueuedInput(this.state, threadId, clientMessageId);
  }
  async lastModelRequest(threadId: string): Promise<ModelRequest | null> {
    return lastModelRequest(this.state, threadId);
  }
  async answerNativeQuestion(
    threadId: string,
    requestId: string,
    answer: UserQuestionAnswer,
  ): Promise<AnswerQuestionOutcome> {
    return answerNativeQuestion(this.state, threadId, requestId, answer);
  }
  async forkThreadSession(
    threadId: string,
    options?: { readonly through?: string },
  ): Promise<OarSessionForkResult> {
    return forkThreadSession(this.state, threadId, options);
  }
  async evictIdleSessions(idleCloseMs?: number): Promise<string[]> {
    return evictIdleSessions(this.state, idleCloseMs);
  }
  async disposeThreadSession(threadId: string): Promise<void> {
    return disposeThreadSession(this.state, threadId);
  }
  async disposeAll(): Promise<void> {
    clearIdleEvictionTimer(this.state);
    return disposeAll(this.state);
  }
}
