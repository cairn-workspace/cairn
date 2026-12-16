import { randomUUID } from 'node:crypto';
import type {
  HarnessRuntime,
  HelperPolicy,
  HelperReportDeliveryState,
  HelperReportOutcome,
  HelperWorkspaceMode,
} from '@cairn/shared';
import { and, eq, inArray } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { helperReport, oarSessionFollowup, session } from '../db/schema.js';
import { isTopModelMember } from './top-models.js';

const _GIB = 1024 * 1024 * 1024;
const ACTIVE_HELPER_STATUSES = ['opening', 'active', 'stopping', 'waiting_question'] as const;
const TERMINAL_PARENT_STATUSES = ['completed', 'failed', 'interrupted', 'disposed'] as const;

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
    '## Helpers (`call_helper`)',
    'You own implementation, review, merging, and verification for this task. Use helpers when independent review, parallel test authoring, or another harness adds clear value:',
    '- Call `list_helper_options` first to inspect installed and signed-in runtimes, models from 常用模型, and remaining Runner capacity.',
    '- Use `call_helper` with `workspace: "shared"` for convention read-only (`约定只读`) inspection or code review on your worktree; never ask a shared helper to modify files.',
    '- Use `call_helper` with `workspace: "own"` when a helper needs to edit code or write tests. Commit your work first (or pass `includeUncommitted: true`) and merge finished helper branches yourself via `merge_helper`.',
    '- Helpers cannot spawn nested helpers (depth 1) and never replace the Coordinator. Answer helper questions with `answer_helper`, inspect reports, and report final results to the Coordinator.',
  ].join('\n');
}

export const COORDINATOR_HELPER_BOUNDARY_NOTE =
  'Select Worker models from 常用模型 (`team_top_models`) via `dispatch_task({ model, helperPolicy })` only when the user names a preference; otherwise omit `model` so the 1st available model in 常用模型 is used, and split large cross-machine work into sibling top-level tasks. Workers manage their own helpers via `call_helper`; never manage helpers, merge helper branches, or expand helper details unless asked (keep helper mentions to one brief clause; use `inspect_task` for detail).';
