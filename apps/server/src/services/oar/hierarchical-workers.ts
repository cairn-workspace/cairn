import { randomUUID } from 'node:crypto';
import type {
  HarnessRuntime,
  HelperPolicy,
  HelperReportDeliveryState,
  HelperReportOutcome,
  HelperWorkspaceMode,
} from '@cairn/shared';
import { and, asc, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { helperReport, oarSessionFollowup, session } from '../../db/schema.js';
import { isTopModelMember } from '../providers/top-models.js';

const _GIB = 1024 * 1024 * 1024;
export const DEFAULT_MAX_RUNNING_HELPERS = 4;
const ACTIVE_HELPER_STATUSES = ['opening', 'active', 'stopping', 'waiting_question'] as const;
const TERMINAL_PARENT_STATUSES = ['completed', 'failed', 'interrupted', 'disposed'] as const;

const helperSlotWaiters = new Map<string, Set<() => void>>();

export function resolveMaxRunningHelpers(override?: number): number {
  if (typeof override === 'number' && Number.isInteger(override) && override > 0) return override;
  const raw = process.env.CAIRN_MAX_RUNNING_HELPERS;
  if (raw !== undefined && raw.trim() !== '') {
    const parsed = Number.parseInt(raw.trim(), 10);
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_MAX_RUNNING_HELPERS;
}

export function notifyHelperSlotChange(machineId: string): void {
  const waiters = helperSlotWaiters.get(machineId);
  if (!waiters || waiters.size === 0) return;
  for (const wake of [...waiters]) wake();
}

export function waitForHelperSlotChange(
  machineId: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  if (timeoutMs <= 0 || signal?.aborted === true) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      const set = helperSlotWaiters.get(machineId);
      set?.delete(finish);
      if (set && set.size === 0) helperSlotWaiters.delete(machineId);
      resolve();
    };
    let set = helperSlotWaiters.get(machineId);
    if (!set) {
      set = new Set();
      helperSlotWaiters.set(machineId, set);
    }
    set.add(finish);
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    signal?.addEventListener('abort', finish, { once: true });
  });
}

export function promoteNextQueuedHelper(
  db: Db,
  input: {
    readonly teamId: string;
    readonly machineId: string;
    readonly maxRunningHelpers?: number;
    readonly now?: number;
  },
): {
  readonly promotedHelperIds: readonly string[];
  readonly cancelledHelperIds: readonly string[];
} {
  const now = input.now ?? Date.now();
  const limit = Math.max(1, resolveMaxRunningHelpers(input.maxRunningHelpers));
  let runningCount = db
    .select({ id: session.id })
    .from(session)
    .where(
      and(
        eq(session.teamId, input.teamId),
        eq(session.kind, 'helper'),
        eq(session.machineId, input.machineId),
        inArray(session.status, [...ACTIVE_HELPER_STATUSES]),
        isNull(session.queuedAt),
      ),
    )
    .all().length;

  const queued = db
    .select({
      id: session.id,
      parentSessionId: session.parentSessionId,
    })
    .from(session)
    .where(
      and(
        eq(session.teamId, input.teamId),
        eq(session.kind, 'helper'),
        eq(session.machineId, input.machineId),
        eq(session.status, 'opening'),
        isNotNull(session.queuedAt),
      ),
    )
    .orderBy(asc(session.queuedAt), asc(session.createdAt))
    .all();

  const promotedHelperIds: string[] = [];
  const cancelledHelperIds: string[] = [];

  for (const candidate of queued) {
    if (runningCount >= limit) break;
    const parent =
      candidate.parentSessionId === null
        ? undefined
        : db
            .select({ status: session.status })
            .from(session)
            .where(eq(session.id, candidate.parentSessionId))
            .get();
    if (
      parent === undefined ||
      (TERMINAL_PARENT_STATUSES as readonly string[]).includes(parent.status)
    ) {
      const cancelled = db
        .update(session)
        .set({ status: 'interrupted', queuedAt: null, closedAt: now, updatedAt: now })
        .where(
          and(
            eq(session.id, candidate.id),
            eq(session.status, 'opening'),
            isNotNull(session.queuedAt),
          ),
        )
        .run();
      if (cancelled.changes > 0) cancelledHelperIds.push(candidate.id);
      continue;
    }
    const promoted = db
      .update(session)
      .set({ status: 'active', queuedAt: null, updatedAt: now })
      .where(
        and(
          eq(session.id, candidate.id),
          eq(session.status, 'opening'),
          isNotNull(session.queuedAt),
        ),
      )
      .run();
    if (promoted.changes > 0) {
      promotedHelperIds.push(candidate.id);
      runningCount += 1;
    }
  }

  return { promotedHelperIds, cancelledHelperIds };
}

export function reopenHelperSessionForTurn(
  db: Db,
  input: {
    readonly teamId: string;
    readonly machineId: string;
    readonly helperSessionId: string;
    readonly parentSessionId: string;
    readonly now?: number;
  },
): typeof session.$inferSelect | null {
  const now = input.now ?? Date.now();
  const helper = db
    .select()
    .from(session)
    .where(
      and(
        eq(session.id, input.helperSessionId),
        eq(session.teamId, input.teamId),
        eq(session.machineId, input.machineId),
        eq(session.kind, 'helper'),
        eq(session.parentSessionId, input.parentSessionId),
      ),
    )
    .get();
  if (helper === undefined) return null;
  const parent = db
    .select({ status: session.status })
    .from(session)
    .where(and(eq(session.id, input.parentSessionId), eq(session.teamId, input.teamId)))
    .get();
  if (
    parent === undefined ||
    (TERMINAL_PARENT_STATUSES as readonly string[]).includes(parent.status)
  ) {
    return null;
  }
  const nextEpoch = helper.runEpoch + 1;
  db.update(session)
    .set({
      runEpoch: nextEpoch,
      status: 'active',
      queuedAt: null,
      closedAt: null,
      updatedAt: now,
    })
    .where(eq(session.id, helper.id))
    .run();
  return db.select().from(session).where(eq(session.id, helper.id)).get() ?? null;
}

export interface AdmitHelperInput {
  readonly teamId: string;
  readonly parentSessionId: string;
  readonly machineId: string;
  readonly runtime: HarnessRuntime;
  readonly workspaceMode: HelperWorkspaceMode;
  readonly maxRunningHelpers: number;
  readonly isMeteredApiKey: boolean;
  readonly meteredApproved: boolean;
  readonly model?: string;
  readonly now?: number;
}

export type AdmitHelperResult =
  | {
      readonly outcome: 'admitted';
      readonly helperSessionId: string;
      readonly state: 'active';
    }
  | {
      readonly outcome: 'queued';
      readonly helperSessionId: string;
      readonly state: 'queued';
      readonly position: number;
    }
  | {
      readonly outcome: 'rejected';
      readonly code: 'depth_limit' | 'parent_not_found' | 'parent_not_running' | 'needs_owner';
      readonly reason: string;
    };

/**
 * Server-authoritative admission and queueing for hierarchical helper sessions (§3.2, §3.4, §3.5).
 * Enforces:
 * - Depth 1: a helper cannot spawn another helper.
 * - Metered API key gate: unapproved metered keys return `needs_owner`.
 * - Per-runner concurrency limit: excess helpers are queued (`status = 'opening'`, `queuedAt != null`)
 *   instead of rejected, with FIFO position returned immediately.
 */
export function admitOrQueueHelper(db: Db, input: AdmitHelperInput): AdmitHelperResult {
  const now = input.now ?? Date.now();
  const parent = db
    .select({
      id: session.id,
      kind: session.kind,
      status: session.status,
      projectId: session.projectId,
    })
    .from(session)
    .where(and(eq(session.id, input.parentSessionId), eq(session.teamId, input.teamId)))
    .get();

  if (parent === undefined) {
    return {
      outcome: 'rejected',
      code: 'parent_not_found',
      reason: `parent session ${input.parentSessionId} was not found`,
    };
  }
  if (parent.kind === 'helper') {
    return {
      outcome: 'rejected',
      code: 'depth_limit',
      reason: 'helpers cannot spawn nested helpers (maximum depth is 1)',
    };
  }
  if ((TERMINAL_PARENT_STATUSES as readonly string[]).includes(parent.status)) {
    return {
      outcome: 'rejected',
      code: 'parent_not_running',
      reason: `parent session ${input.parentSessionId} is already ${parent.status}`,
    };
  }
  if (
    input.isMeteredApiKey &&
    !input.meteredApproved &&
    !isTopModelMember(db, input.teamId, input.model)
  ) {
    return {
      outcome: 'rejected',
      code: 'needs_owner',
      reason:
        'metered API key helpers require owner approval or membership in 常用模型 (team_top_models)',
    };
  }

  const runningHelpers = db
    .select({ id: session.id, queuedAt: session.queuedAt, status: session.status })
    .from(session)
    .where(
      and(
        eq(session.teamId, input.teamId),
        eq(session.kind, 'helper'),
        eq(session.machineId, input.machineId),
        inArray(session.status, [...ACTIVE_HELPER_STATUSES]),
      ),
    )
    .all();

  const runningCount = runningHelpers.filter((row) => row.queuedAt === null).length;
  const queuedCount = runningHelpers.filter((row) => row.queuedAt !== null).length;
  const helperSessionId = `hs_${randomUUID()}`;

  if (runningCount < Math.max(1, input.maxRunningHelpers)) {
    db.insert(session)
      .values({
        id: helperSessionId,
        teamId: input.teamId,
        kind: 'helper',
        runtime: input.runtime,
        runtimeSessionId: null,
        machineId: input.machineId,
        projectId: parent.projectId,
        parentSessionId: input.parentSessionId,
        workspaceMode: input.workspaceMode,
        sharedWrite: false,
        queuedAt: null,
        status: 'active',
        runEpoch: 1,
        nextGlobalSeq: 1,
        epochCursors: {},
        checkpointEveryRecords: 1000,
        disposeAfterIdleMs: null,
        dispatchLossCount: 0,
        createdAt: now,
        updatedAt: now,
        closedAt: null,
        ship: null,
      })
      .run();
    return { outcome: 'admitted', helperSessionId, state: 'active' };
  }

  db.insert(session)
    .values({
      id: helperSessionId,
      teamId: input.teamId,
      kind: 'helper',
      runtime: input.runtime,
      runtimeSessionId: null,
      machineId: input.machineId,
      projectId: parent.projectId,
      parentSessionId: input.parentSessionId,
      workspaceMode: input.workspaceMode,
      sharedWrite: false,
      queuedAt: now,
      status: 'opening',
      runEpoch: 1,
      nextGlobalSeq: 1,
      epochCursors: {},
      checkpointEveryRecords: 1000,
      disposeAfterIdleMs: null,
      dispatchLossCount: 0,
      createdAt: now,
      updatedAt: now,
      closedAt: null,
      ship: null,
    })
    .run();

  return {
    outcome: 'queued',
    helperSessionId,
    state: 'queued',
    position: queuedCount + 1,
  };
}

export interface RecordHelperReportInput {
  readonly teamId: string;
  readonly helperSessionId: string;
  readonly parentSessionId: string;
  readonly turn: number;
  readonly outcome: HelperReportOutcome;
  readonly summary: string;
  readonly branch?: string | null;
  readonly headSha?: string | null;
  readonly diffstat?: string | null;
  readonly sharedWrite?: boolean;
  readonly now?: number;
}

export interface RecordHelperReportResult {
  readonly reportId: string;
  readonly duplicate: boolean;
  readonly deliveryState: HelperReportDeliveryState;
  readonly shouldDeliverToParent: boolean;
}

/**
 * Idempotent helper report persistence keyed by `(helperSessionId, turn)` (§3.2, §4 step 9).
 * If the parent Worker is already terminal/stopped, the report is persisted as
 * `undelivered_parent_stopped` and MUST NOT wake the parent (§3.7).
 */
export function recordHelperReport(
  db: Db,
  input: RecordHelperReportInput,
): RecordHelperReportResult {
  const now = input.now ?? Date.now();
  const existing = db
    .select({ id: helperReport.id, deliveryState: helperReport.deliveryState })
    .from(helperReport)
    .where(
      and(
        eq(helperReport.helperSessionId, input.helperSessionId),
        eq(helperReport.turn, input.turn),
      ),
    )
    .get();

  if (existing !== undefined) {
    return {
      reportId: existing.id,
      duplicate: true,
      deliveryState: existing.deliveryState,
      shouldDeliverToParent: false,
    };
  }

  const parent = db
    .select({ status: session.status })
    .from(session)
    .where(eq(session.id, input.parentSessionId))
    .get();

  const parentStopped =
    parent === undefined || (TERMINAL_PARENT_STATUSES as readonly string[]).includes(parent.status);
  const deliveryState: HelperReportDeliveryState = parentStopped
    ? 'undelivered_parent_stopped'
    : 'pending';
  const reportId = `hr_${randomUUID()}`;

  db.insert(helperReport)
    .values({
      id: reportId,
      teamId: input.teamId,
      helperSessionId: input.helperSessionId,
      parentSessionId: input.parentSessionId,
      turn: input.turn,
      outcome: input.outcome,
      summary: input.summary,
      branch: input.branch ?? null,
      headSha: input.headSha ?? null,
      diffstat: input.diffstat ?? null,
      sharedWrite: Boolean(input.sharedWrite),
      deliveryState,
      createdAt: now,
      deliveredAt: null,
    })
    .run();

  if (input.sharedWrite) {
    db.update(session)
      .set({ sharedWrite: true, updatedAt: now })
      .where(eq(session.id, input.helperSessionId))
      .run();
  }

  return {
    reportId,
    duplicate: false,
    deliveryState,
    shouldDeliverToParent: !parentStopped,
  };
}

/**
 * Cascade stop helpers when their parent Worker stops (§3.7):
 * - Marks all active/queued child helpers `interrupted` with `closedAt` and clears `queuedAt`.
 * - Marks any pending reports for that parent as `undelivered_parent_stopped`.
 */
export function cascadeStopHelpersForParent(
  db: Db,
  parentSessionId: string,
  now = Date.now(),
): { readonly stoppedHelperIds: readonly string[]; readonly suppressedReports: number } {
  const activeHelpers = db
    .select({ id: session.id })
    .from(session)
    .where(
      and(
        eq(session.kind, 'helper'),
        eq(session.parentSessionId, parentSessionId),
        inArray(session.status, [...ACTIVE_HELPER_STATUSES]),
      ),
    )
    .all();

  const stoppedHelperIds = activeHelpers.map((row) => row.id);
  if (stoppedHelperIds.length > 0) {
    db.update(session)
      .set({
        status: 'interrupted',
        queuedAt: null,
        closedAt: now,
        updatedAt: now,
      })
      .where(inArray(session.id, stoppedHelperIds))
      .run();
    db.delete(oarSessionFollowup)
      .where(
        and(
          inArray(oarSessionFollowup.sessionId, stoppedHelperIds),
          inArray(oarSessionFollowup.state, ['queued_offline', 'relayed', 'resuming']),
        ),
      )
      .run();
  }

  const suppressed = db
    .update(helperReport)
    .set({ deliveryState: 'undelivered_parent_stopped' })
    .where(
      and(
        eq(helperReport.parentSessionId, parentSessionId),
        eq(helperReport.deliveryState, 'pending'),
      ),
    )
    .run();

  return { stoppedHelperIds, suppressedReports: suppressed.changes };
}

export const DEFAULT_HELPER_POLICY: HelperPolicy = 'inherit';

export function resolveEffectiveHelperPolicy(input: {
  readonly teamHelpersEnabled?: boolean | undefined;
  readonly taskHelperPolicy?: HelperPolicy | null | undefined;
}): 'enabled' | 'disabled' {
  if (input.teamHelpersEnabled === false) return 'disabled';
  const taskPolicy = input.taskHelperPolicy ?? DEFAULT_HELPER_POLICY;
  return taskPolicy === 'none' ? 'disabled' : 'enabled';
}

export function buildWorkerHelperInstructions(
  policy: HelperPolicy = DEFAULT_HELPER_POLICY,
  options?: { readonly teamHelpersEnabled?: boolean | undefined },
): string {
  const effective = resolveEffectiveHelperPolicy({
    teamHelpersEnabled: options?.teamHelpersEnabled,
    taskHelperPolicy: policy,
  });
  if (effective === 'disabled') {
    return [
      '## Helper Policy',
      'Helpers are disabled for this task (`helperPolicy: none`). Complete the implementation directly without invoking `call_helper`.',
    ].join('\n');
  }
  return [
    '## Adaptive Helpers (`call_helper`, max depth 1)',
    'You own implementation, review, merging, and verification for this task. Inspect the codebase first, classify task difficulty, and adaptively choose whether to spawn depth-1 helpers (`MAX_HELPER_DEPTH = 1`; helpers cannot spawn nested helpers and never replace the Coordinator):',
    '- **T0 (Trivial / Localized)**: single-spot or `< ~40`-line straightforward change with zero schema/protocol/UI-layout risk -> DO NOT invoke `call_helper`; implement and verify directly.',
    '- **T1 (Moderate / Logic, State, API, or UI)**: non-trivial logic, state/DB/route change, tricky bug, or UI change -> implement & test first, then spawn **1 read-only review helper** (`call_helper` with `workspaceMode: "shared"` and wait synchronously via `wait_helpers`, preferring a different model from 常用模型 via `list_helper_options` if available), fix any genuine issues it raises, then finish.',
    '- **T2 (Cross-Cutting / Multi-Module)**: spans 2+ independent areas -> split cleanly into parallel isolated helpers using `workspaceMode: "worktree"` (for each helper\'s own git worktree), wait with `wait_helpers`, integrate via `merge_helper`, run combined verification, then do a final check.',
    '- Use `list_helper_options` to inspect installed/signed-in runtimes and 常用模型, `workspaceMode: "shared"` strictly for physical read-only review (never ask a shared helper to edit files), `workspaceMode: "worktree"` when a helper needs its own writable branch/worktree (commit or discard parent uncommitted edits before `merge_helper`), `answer_helper` for helper questions, and `wait_helpers` to collect reports in the same turn before finishing.',
  ].join('\n');
}

export const COORDINATOR_HELPER_BOUNDARY_NOTE =
  'Select Worker models from 常用模型 (`team_top_models`) via `dispatch_task({ model, helperPolicy })` only when the user names a preference; otherwise omit `model` so the 1st available model in 常用模型 is used, and split large cross-machine work into sibling top-level tasks. Set `helperPolicy: "none"` ONLY for obviously trivial 1-step micro-tasks (typo, 1-line copy tweak, simple Q&A/lookup); otherwise omit `helperPolicy` (defaults to `inherit`) so the Worker inspects the code and decides. Workers manage their own helpers via `call_helper`; never manage helpers, merge helper branches, or expand helper details unless asked (keep helper mentions to one brief clause; use `inspect_task` for detail).';
