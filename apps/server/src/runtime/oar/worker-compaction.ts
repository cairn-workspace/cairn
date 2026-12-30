import {
  type AvailableInstallation,
  forkOarRuntimeSession,
  isWorkspaceTaskRole,
  type OarRuntimeClient,
  type RawEvent,
  type RefusedSessionOptions,
  type SessionOptions,
} from '@cairn/oar-runtime';
import { type CompactionRoleThresholdOverrides, compactionThresholdsForRole } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { session, todo } from '../../db/schema.js';
import type { Db } from '../../db/types.js';
import {
  armRoleIdlePreTtlCompaction,
  modelCacheTtlMs,
} from '../../runtime/conversations/compaction-window.js';
import {
  appendIncrementalTurnsToBrief,
  composeRoleHandoffBrief,
} from '../../runtime/conversations/role-compaction.js';
import {
  collectIncrementalTurnsSince,
  DEFAULT_SHADOW_COMPACTION_TIMEOUT_MS,
  type PreparedShadowSession,
  runWithShadowTimeout,
  type ShadowCompactionInspection,
  type ShadowCompactionSlot,
  type ShadowIncrementalTurn,
} from '../../runtime/conversations/shadow-compaction.js';
import {
  hasPendingParkedOarQuestion,
  hasPendingTaskCard,
} from '../../services/coordinator/coordinator-question-store.js';
import {
  collectHandoffFacts,
  deterministicHandoffBrief,
  estimateLastTurnCacheUsage,
  HANDOFF_BRIEF_MAX_CHARS,
} from './oar-handoff-facts.js';
import {
  applyWorkerShadowHandoff,
  type OarSessionHandoffDeps,
  type WorkerForkSummarize,
  type WorkerForkSummarizeInput,
  type WorkerForkSummarizeResult,
} from './oar-session-handoff.js';
import { isSupersededWorkerSession } from './superseded-session.js';
import { hasPendingQuestionFollowup } from './worker-dispatch-followup-store.js';

const DEFAULT_FALLBACK_WINDOW = 500_000;
const APPLIED_COMPACTION_COOLDOWN_MS = 10 * 60_000;

interface WorkerPreparedBrief {
  readonly brief: string;
  readonly summaryKind: 'native' | 'deterministic';
}

export type { WorkerForkSummarize, WorkerForkSummarizeInput, WorkerForkSummarizeResult };

export interface WorkerForkTarget {
  readonly client: OarRuntimeClient;
  readonly installation: AvailableInstallation;
  readonly sourceSessionId: string;
  readonly baseOptions: SessionOptions;
  readonly through?: string;
  readonly refusedSessionOptions?: RefusedSessionOptions;
}

const WORKER_FORK_SUMMARY_TIMEOUT_MS = 60_000;

function workerForkSummaryPrompt(input: WorkerForkSummarizeInput): string {
  return [
    'Write a concise handoff summary (under 400 words) so a fresh session can continue this task seamlessly.',
    'Cover: task goal, completed progress, current workspace changes, and next steps.',
    'Never include secrets, tokens, or credentials.',
    '',
    `Task goal: ${input.goal}`,
    ...(input.diffStat.trim() !== '' ? ['', 'Workspace git diff --stat:', input.diffStat] : []),
    ...(input.rateLimitLine.trim() !== '' ? ['', input.rateLimitLine] : []),
  ].join('\n');
}

export function createWorkerForkSummarizer(opts: {
  readonly resolveTarget: (sessionId: string) => Promise<WorkerForkTarget | null>;
  readonly timeoutMs?: number;
}): WorkerForkSummarize {
  const timeoutMs = opts.timeoutMs ?? WORKER_FORK_SUMMARY_TIMEOUT_MS;
  return async (input) => {
    const target = await opts.resolveTarget(input.sessionId);
    if (target === null) {
      return {
        ok: false,
        code: 'account_unavailable',
        reason: 'no forkable worker session target',
      };
    }
    const forked = await forkOarRuntimeSession({
      client: target.client,
      installation: target.installation,
      sourceSessionId: target.sourceSessionId,
      baseOptions: target.baseOptions,
      ...(target.through !== undefined ? { through: target.through } : {}),
      ...(target.refusedSessionOptions !== undefined
        ? { refusedSessionOptions: target.refusedSessionOptions }
        : {}),
    });
    if (!forked.ok) {
      return { ok: false, code: 'fork_unsupported', reason: forked.reason };
    }
    const forkedSession = forked.session;
    let text = '';
    let settle: ((answer: string | null) => void) | null = null;
    const unsubscribe = forkedSession.rawEvents((record: RawEvent) => {
      if (record.kind !== 'frame' || record.agentPath.length > 0) return;
      for (const event of record.body.events) {
        if (event.kind === 'text_delta') text += event.text;
        else if (event.kind === 'tool_call_started') text = '';
        else if (event.kind === 'turn_ended') {
          settle?.(event.outcome.kind === 'completed' ? text.trim() : null);
        }
      }
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const answer = new Promise<string | null>((resolve) => {
        settle = resolve;
        timer = setTimeout(() => resolve(null), timeoutMs);
        timer.unref?.();
      });
      const outcome = await forkedSession.prompt(workerForkSummaryPrompt(input));
      const summary = outcome.kind === 'rejected' ? null : await answer;
      return { ok: true, summary: summary !== null && summary.trim() !== '' ? summary : null };
    } finally {
      clearTimeout(timer);
      settle = null;
      unsubscribe();
      await forkedSession.dispose().catch(() => {});
    }
  };
}

export interface WorkerCompactionEngineDeps {
  readonly now?: () => number;
  readonly readContext: (sessionId: string) => {
    readonly contextTokens: number | null;
    readonly contextWindow: number | null;
    readonly cacheRead: number | null;
    readonly ttlMs: number | null;
    readonly model: string | null;
  };
  readonly buildHandoffInput: (
    sessionId: string,
    boundaryAtMs: number,
  ) => Promise<{
    readonly goal: string;
    readonly tail: string;
    readonly diffStat: string;
    readonly rateLimitLine: string;
    readonly fallbackBrief: string;
  }>;
  readonly forkSummarize?: WorkerForkSummarize;
  readonly summarize?: (input: {
    readonly sessionId: string;
    readonly goal: string;
    readonly tail: string;
    readonly diffStat: string;
    readonly rateLimitLine: string;
  }) => Promise<string | null>;
  readonly readIncrementalTurns: (
    sessionId: string,
    boundaryAtMs: number,
  ) => ShadowIncrementalTurn[];
  readonly isIdleForEpoch: (sessionId: string, runEpoch: number) => boolean;
  readonly shouldArmIdlePreTtl?: (sessionId: string, runEpoch: number) => boolean;
  readonly applyHandoff: (input: {
    readonly sessionId: string;
    readonly baseRunEpoch: number;
    readonly brief: string;
    readonly trigger: 'context_threshold' | 'idle_pre_ttl';
  }) => Promise<boolean>;
  readonly readLastCompactionAt?: (sessionId: string) => number | undefined;
  readonly shadowCompactionTimeoutMs?: number;
  readonly preTtlIdleLeadMs?: number;
  readonly preTtlIdleDelayOverrideMs?: number;
  readonly overrides?: CompactionRoleThresholdOverrides;
  readonly log?: (line: string) => void;
}

/**
 * Worker side of the single compaction model. Uses the exact same role-threshold
 * interface, pre-TTL idle timer, shadow slot lifecycle, incremental-turn capture,
 * and Brief composer as Coordinator, parameterized only by role `'worker'`.
 * Applies only while the Worker session is idle (`warm_idle`) between turns and
 * never runs summaries on an exhausted Worker account.
 */
export class WorkerCompactionEngine {
  private readonly slots = new Map<string, ShadowCompactionSlot<WorkerPreparedBrief>>();
  private readonly slotEpochs = new Map<string, number>();
  private readonly slotBoundaries = new Map<string, number>();
  private readonly idleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly lastAppliedAt = new Map<string, number>();
  private readonly applying = new Set<string>();
  private disposed = false;

  constructor(private readonly deps: WorkerCompactionEngineDeps) {}

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private canArmIdlePreTtl(sessionId: string, runEpoch: number): boolean {
    return this.deps.shouldArmIdlePreTtl
      ? this.deps.shouldArmIdlePreTtl(sessionId, runEpoch)
      : false;
  }

  inspect(sessionId: string): ShadowCompactionInspection & { hasIdleTimer: boolean } {
    const slot = this.slots.get(sessionId) ?? null;
    return {
      state: slot === null ? 'idle' : slot.state,
      incrementalTurns: slot === null ? 0 : slot.incrementalTurns.length,
      processingQueue: slot !== null && slot.state === 'preparing',
      hasIdleTimer: this.idleTimers.has(sessionId),
    };
  }

  onStatus(sessionId: string, status: string, runEpoch: number): void {
    if (this.disposed) return;
    if (
      status === 'active' ||
      status === 'opening' ||
      status === 'waiting_approval' ||
      status === 'waiting_question' ||
      status === 'needs_attention'
    ) {
      this.clearIdleTimer(sessionId);
      return;
    }
    if (status !== 'warm_idle') {
      this.clearIdleTimer(sessionId);
      this.abortSlot(sessionId);
      return;
    }

    this.clearIdleTimer(sessionId);
    const existing = this.slots.get(sessionId);
    if (existing !== undefined) {
      if (existing.state === 'ready') void this.applyIfReady(sessionId);
      return;
    }

    const ctx = this.deps.readContext(sessionId);
    const window =
      ctx.contextWindow !== null && ctx.contextWindow > 0
        ? ctx.contextWindow
        : DEFAULT_FALLBACK_WINDOW;
    const thresholds = compactionThresholdsForRole('worker', window, {
      modelId: ctx.model,
      ...(this.deps.overrides !== undefined ? { overrides: this.deps.overrides } : {}),
    });

    const lastApplied = Math.max(
      this.lastAppliedAt.get(sessionId) ?? 0,
      this.deps.readLastCompactionAt?.(sessionId) ?? 0,
    );
    const cooldownElapsed = this.now() - lastApplied >= APPLIED_COMPACTION_COOLDOWN_MS;
    if (cooldownElapsed && ctx.contextTokens !== null && ctx.contextTokens >= thresholds.shadowAt) {
      void this.startShadow(sessionId, 'context_threshold', runEpoch);
      return;
    }

    if (!this.canArmIdlePreTtl(sessionId, runEpoch)) return;

    const armed = armRoleIdlePreTtlCompaction({
      role: 'worker',
      ttlMs: ctx.ttlMs,
      contextTokens: ctx.contextTokens,
      cacheRead: ctx.cacheRead,
      ...(this.deps.preTtlIdleLeadMs !== undefined ? { leadMs: this.deps.preTtlIdleLeadMs } : {}),
      ...(this.deps.preTtlIdleDelayOverrideMs !== undefined
        ? { delayOverrideMs: this.deps.preTtlIdleDelayOverrideMs }
        : {}),
      isStillIdle: () => {
        this.idleTimers.delete(sessionId);
        return (
          !this.disposed &&
          this.deps.isIdleForEpoch(sessionId, runEpoch) &&
          this.canArmIdlePreTtl(sessionId, runEpoch)
        );
      },
      onFire: () => {
        void this.startShadow(sessionId, 'idle_pre_ttl', runEpoch);
      },
    });
    if (armed.timer !== null) this.idleTimers.set(sessionId, armed.timer);
  }

  private async startShadow(
    sessionId: string,
    trigger: 'context_threshold' | 'idle_pre_ttl',
    runEpoch: number,
  ): Promise<void> {
    if (this.disposed || this.slots.has(sessionId)) return;
    if (!this.deps.isIdleForEpoch(sessionId, runEpoch)) return;
    if (trigger === 'idle_pre_ttl' && !this.canArmIdlePreTtl(sessionId, runEpoch)) return;
    const slot: ShadowCompactionSlot<WorkerPreparedBrief> = {
      state: 'preparing',
      trigger,
      startedAt: this.now(),
      incrementalTurns: [],
      abortController: new AbortController(),
      promise: Promise.resolve(),
      prepared: null,
    };
    const boundaryAtMs = this.now();
    this.slots.set(sessionId, slot);
    this.slotEpochs.set(sessionId, runEpoch);
    this.slotBoundaries.set(sessionId, boundaryAtMs);

    const run = async (): Promise<void> => {
      const timeoutMs = this.deps.shadowCompactionTimeoutMs ?? DEFAULT_SHADOW_COMPACTION_TIMEOUT_MS;
      try {
        const preparedBrief = await runWithShadowTimeout(
          this.prepareBrief(sessionId, slot, boundaryAtMs),
          timeoutMs,
          slot.abortController.signal,
        );
        if (slot.abortController.signal.aborted || this.disposed) return;
        if (this.slots.get(sessionId) !== slot) return;
        slot.prepared = {
          live: preparedBrief,
          credentialFingerprint: '',
          flush: 'done',
          route: 'handoff',
        };
        slot.state = 'ready';
        await this.applyIfReady(sessionId);
      } catch (error) {
        if (!slot.abortController.signal.aborted) {
          this.deps.log?.(
            `worker ${trigger} compaction skipped for ${sessionId}: ${error instanceof Error ? error.message : 'error'}`,
          );
        }
      } finally {
        if (slot.state !== 'ready' && this.slots.get(sessionId) === slot) {
          this.slots.delete(sessionId);
          this.slotEpochs.delete(sessionId);
          this.slotBoundaries.delete(sessionId);
        }
      }
    };
    slot.promise = run();
    await slot.promise;
  }

  private async prepareBrief(
    sessionId: string,
    slot: ShadowCompactionSlot<WorkerPreparedBrief>,
    boundaryAtMs: number,
  ): Promise<WorkerPreparedBrief> {
    const input = await this.deps.buildHandoffInput(sessionId, boundaryAtMs);
    const summaryInput: WorkerForkSummarizeInput = {
      sessionId,
      goal: input.goal,
      tail: input.tail !== '' ? input.tail : '(no prior steps recorded)',
      diffStat: input.diffStat,
      rateLimitLine: input.rateLimitLine,
    };
    let rawSummaryText: string | null = null;
    if (this.deps.forkSummarize !== undefined) {
      try {
        const forked = await this.deps.forkSummarize(summaryInput);
        if (forked.ok && forked.summary !== null && forked.summary.trim() !== '') {
          rawSummaryText = forked.summary;
        }
      } catch {
        rawSummaryText = null;
      }
    }
    if (rawSummaryText === null && this.deps.summarize !== undefined) {
      try {
        rawSummaryText = await this.deps.summarize(summaryInput);
      } catch {
        rawSummaryText = null;
      }
    }
    if (slot.abortController.signal.aborted) {
      throw new Error('worker shadow compaction aborted');
    }
    for (const turn of this.deps.readIncrementalTurns(sessionId, boundaryAtMs)) {
      slot.incrementalTurns.push(turn);
    }
    return composeRoleHandoffBrief({
      goal: input.goal,
      rawSummaryText,
      fallbackBrief: input.fallbackBrief,
      incrementalTurnsText: '',
      maxChars: HANDOFF_BRIEF_MAX_CHARS,
    });
  }

  private async applyIfReady(sessionId: string): Promise<void> {
    const slot = this.slots.get(sessionId);
    const baseRunEpoch = this.slotEpochs.get(sessionId);
    if (
      slot === undefined ||
      baseRunEpoch === undefined ||
      slot.state !== 'ready' ||
      slot.prepared === null ||
      this.applying.has(sessionId) ||
      this.disposed
    ) {
      return;
    }
    if (!this.deps.isIdleForEpoch(sessionId, baseRunEpoch)) return;
    const prepared = slot.prepared;
    this.applying.add(sessionId);
    try {
      const boundaryAtMs = this.slotBoundaries.get(sessionId);
      const finalTurns =
        boundaryAtMs !== undefined ? this.deps.readIncrementalTurns(sessionId, boundaryAtMs) : [];
      const finalBrief = appendIncrementalTurnsToBrief(
        prepared.live.brief,
        finalTurns,
        HANDOFF_BRIEF_MAX_CHARS,
      );
      const ok = await this.deps.applyHandoff({
        sessionId,
        baseRunEpoch,
        brief: finalBrief,
        trigger: slot.trigger,
      });
      if (this.slots.get(sessionId) === slot) {
        this.slots.delete(sessionId);
        this.slotEpochs.delete(sessionId);
        this.slotBoundaries.delete(sessionId);
      }
      this.pruneAppliedCooldowns();
      if (ok) {
        this.lastAppliedAt.set(sessionId, this.now());
      }
    } catch (error) {
      this.deps.log?.(
        `worker shadow handoff apply failed for ${sessionId}: ${error instanceof Error ? error.message : 'error'}`,
      );
    } finally {
      this.applying.delete(sessionId);
    }
  }

  private clearIdleTimer(sessionId: string): void {
    const timer = this.idleTimers.get(sessionId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.idleTimers.delete(sessionId);
    }
  }

  private abortSlot(sessionId: string): void {
    const slot = this.slots.get(sessionId);
    if (slot === undefined) return;
    this.slots.delete(sessionId);
    this.slotEpochs.delete(sessionId);
    this.slotBoundaries.delete(sessionId);
    slot.abortController.abort();
    const prepared: PreparedShadowSession<WorkerPreparedBrief> | null = slot.prepared;
    slot.prepared = null;
    prepared?.onDiscard?.();
  }

  private pruneAppliedCooldowns(): void {
    const cutoff = this.now() - APPLIED_COMPACTION_COOLDOWN_MS;
    for (const [id, ts] of this.lastAppliedAt) {
      if (ts < cutoff) this.lastAppliedAt.delete(id);
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const key of [...this.idleTimers.keys()]) this.clearIdleTimer(key);
    for (const key of [...this.slots.keys()]) this.abortSlot(key);
    this.lastAppliedAt.clear();
  }
}

export function isWorkerAwaitingHumanInput(db: Db, sessionId: string): boolean {
  if (
    hasPendingTaskCard(db, sessionId) ||
    hasPendingParkedOarQuestion(db, sessionId) ||
    hasPendingQuestionFollowup(db, sessionId)
  ) {
    return true;
  }
  const linked = db
    .select({ phase: todo.phase, archivedAt: todo.archivedAt })
    .from(todo)
    .where(eq(todo.latestBuildId, sessionId))
    .get();
  return linked !== undefined && linked.archivedAt === null && linked.phase === 'needs_input';
}

const enginesByHost = new WeakMap<object, WorkerCompactionEngine>();

/**
 * Host entry point invoked from the worker session status route with narrow
 * `OarSessionHandoffDeps`. Never imports `context.ts` (avoids import cycles).
 */
export function notifyWorkerRoleCompaction(
  hostKey: object,
  deps: OarSessionHandoffDeps,
  input: { readonly sessionId: string; readonly status: string; readonly runEpoch: number },
): void {
  const summarizeFn = deps.summarize;
  const forkSummarizeFn = deps.forkSummarize;
  let engine = enginesByHost.get(hostKey);
  if (engine === undefined) {
    engine = new WorkerCompactionEngine({
      readContext: (sessionId) => {
        const est = estimateLastTurnCacheUsage(deps.store, sessionId);
        const meta = deps.store.readSessionMetadata(sessionId);
        const model = (typeof meta?.model === 'string' ? meta.model : null) ?? est.model;
        return {
          contextTokens: est.contextTokens,
          contextWindow: est.contextWindow,
          cacheRead: est.cacheRead,
          ttlMs:
            model !== null
              ? modelCacheTtlMs({
                  model,
                  cacheWrite: est.cacheWrite,
                  cacheWrite1h: est.cacheWrite1h,
                  env: process.env,
                })
              : null,
          model,
        };
      },
      buildHandoffInput: async (sessionId) => {
        const linkedTodo = deps.db
          .select()
          .from(todo)
          .where(eq(todo.latestBuildId, sessionId))
          .get();
        const facts = await collectHandoffFacts(
          { store: deps.store },
          { sessionId, ...(linkedTodo !== undefined ? { linkedTodoRow: linkedTodo } : {}) },
        );
        return {
          goal: facts.goal,
          tail: facts.summaryTail ?? facts.stepLines.join('\n'),
          diffStat: facts.diffStat,
          rateLimitLine: facts.rateLimitLine,
          fallbackBrief: deterministicHandoffBrief(facts),
        };
      },
      ...(forkSummarizeFn !== undefined ? { forkSummarize: forkSummarizeFn } : {}),
      ...(summarizeFn !== undefined
        ? {
            summarize: (s: {
              sessionId: string;
              goal: string;
              tail: string;
              diffStat: string;
              rateLimitLine: string;
            }) => {
              const projectId =
                deps.db
                  .select({ projectId: session.projectId })
                  .from(session)
                  .where(eq(session.id, s.sessionId))
                  .get()?.projectId ?? null;
              return summarizeFn({
                teamId: deps.teamId,
                projectId,
                goal: s.goal,
                tail: s.tail,
                diffStat: s.diffStat,
                rateLimitLine: s.rateLimitLine,
              });
            },
          }
        : {}),
      readIncrementalTurns: (sessionId, boundaryAtMs) =>
        collectIncrementalTurnsSince(deps.store.readAll(sessionId), boundaryAtMs),
      isIdleForEpoch: (sessionId, runEpoch) => {
        const row = deps.db
          .select({ status: session.status, runEpoch: session.runEpoch, kind: session.kind })
          .from(session)
          .where(eq(session.id, sessionId))
          .get();
        if (row === undefined || !isWorkspaceTaskRole(row.kind)) return false;
        if (row.status !== 'warm_idle' || row.runEpoch !== runEpoch) return false;
        if (isSupersededWorkerSession(deps.db, sessionId)) return false;
        const meta = deps.store.readSessionMetadata(sessionId);
        if (meta?.pendingShip !== undefined && meta?.pendingShip !== null) return false;
        if (meta?.pendingAccountSwitchEpoch !== undefined) return false;
        if (meta?.pendingModelSwitchEpoch !== undefined) return false;
        return true;
      },
      shouldArmIdlePreTtl: (sessionId) => isWorkerAwaitingHumanInput(deps.db, sessionId),
      applyHandoff: (applyInput) => applyWorkerShadowHandoff(deps, applyInput),
      readLastCompactionAt: (sessionId) =>
        deps.store.readSessionMetadata(sessionId)?.compaction?.lastAt,
      ...(deps.logger !== undefined
        ? {
            log: (line: string) =>
              deps.logger?.warn({ sessionComponent: 'worker-compaction' }, line),
          }
        : {}),
    });
    enginesByHost.set(hostKey, engine);
  }
  engine.onStatus(input.sessionId, input.status, input.runEpoch);
}
