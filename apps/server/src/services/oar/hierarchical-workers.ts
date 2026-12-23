import { randomUUID } from 'node:crypto';
import type {
  HarnessRuntime,
  HelperPolicy,
  HelperReportDeliveryState,
  HelperReportOutcome,
  HelperWorkspaceMode,
} from '@cairn/shared';
import { CLIENT_ERROR_CODES, DEFAULT_CHECKPOINT_EVERY_RECORDS } from '@cairn/shared';
import { and, asc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';
import type { Db } from '../../db/client.js';
import { helperReport, oarSessionFollowup, session } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';

export const DEFAULT_MAX_RUNNING_HELPERS = 4;
const ACTIVE_HELPER_SLOT_STATUSES = [
  'opening',
  'active',
  'stopping',
  'waiting_approval',
  'waiting_question',
] as const;
const LIVE_HELPER_STATUSES = [
  'opening',
  'active',
  'stopping',
  'warm_idle',
  'waiting_approval',
  'waiting_question',
  'needs_attention',
  'rate_limited',
  'parked_offline',
] as const;
const TERMINAL_PARENT_STATUSES = ['completed', 'failed', 'interrupted', 'disposed'] as const;
const STOPPED_PARENT_STATUSES: ReadonlySet<string> = new Set([
  'stopping',
  'failed',
  'interrupted',
  'disposed',
]);

const helperSlotWaitersByDb = new WeakMap<Db, Map<string, Set<() => void>>>();

function waitersMapForDb(db: Db): Map<string, Set<() => void>> {
  let map = helperSlotWaitersByDb.get(db);
  if (!map) {
    map = new Map();
    helperSlotWaitersByDb.set(db, map);
  }
  return map;
}

export function resolveMaxRunningHelpers(override?: number): number {
  if (typeof override === 'number' && Number.isInteger(override) && override > 0) return override;
  const raw = process.env.CAIRN_MAX_RUNNING_HELPERS;
  if (raw !== undefined && raw.trim() !== '') {
    const parsed = Number.parseInt(raw.trim(), 10);
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_MAX_RUNNING_HELPERS;
}

export function notifyHelperSlotChange(db: Db, machineId: string): void {
  const waiters = helperSlotWaitersByDb.get(db)?.get(machineId);
  if (!waiters || waiters.size === 0) return;
  for (const wake of [...waiters]) wake();
}

export function waitForHelperSlotChange(
  db: Db,
  machineId: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  if (timeoutMs <= 0 || signal?.aborted === true) return Promise.resolve();
  const helperSlotWaiters = waitersMapForDb(db);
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
        inArray(session.status, [...ACTIVE_HELPER_SLOT_STATUSES]),
        isNull(session.queuedAt),
      ),
    )
    .all().length;

  const queued = db
    .select({
      id: session.id,
      parentSessionId: session.parentSessionId,
      runEpoch: session.runEpoch,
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
    .orderBy(asc(session.queuedAt), asc(session.createdAt), sql`rowid ASC`)
    .all();

  const promotedHelperIds: string[] = [];
  const cancelledHelperIds: string[] = [];

  for (const candidate of queued) {
    const parent =
      candidate.parentSessionId === null
        ? undefined
        : db
            .select({ status: session.status, runEpoch: session.runEpoch })
            .from(session)
            .where(eq(session.id, candidate.parentSessionId))
            .get();
    if (
      parent === undefined ||
      parent.runEpoch !== candidate.runEpoch ||
      STOPPED_PARENT_STATUSES.has(parent.status) ||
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
    if (runningCount >= limit) break;
    const promoted = db
      .update(session)
      .set({ queuedAt: null, updatedAt: now })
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

export interface RegisterHelperInput {
  readonly teamId: string;
  readonly machineId: string;
  readonly parentSessionId: string;
  readonly parentRunEpoch: number;
  readonly helperKey: string;
  readonly runtime: HarnessRuntime;
  readonly runtimeSessionId?: string | undefined;
  readonly workspaceMode: HelperWorkspaceMode;
  readonly maxRunningHelpers?: number | undefined;
  readonly now?: number;
}

function refuseHelper(code: string, message: string): never {
  throw new HttpError(code === CLIENT_ERROR_CODES.sessionNotFound ? 404 : 409, message, undefined, {
    code,
  });
}

export function registerHelperSession(
  db: Db,
  input: RegisterHelperInput,
): { readonly session: typeof session.$inferSelect; readonly created: boolean } {
  const parent = db
    .select()
    .from(session)
    .where(
      and(
        eq(session.id, input.parentSessionId),
        eq(session.teamId, input.teamId),
        eq(session.machineId, input.machineId),
      ),
    )
    .get();
  if (parent === undefined) {
    refuseHelper(
      CLIENT_ERROR_CODES.sessionNotFound,
      `OAR session ${input.parentSessionId} not found`,
    );
  }
  if (parent.kind !== 'worker') {
    refuseHelper('helper_depth_limit', 'only a worker can start helpers');
  }
  if (STOPPED_PARENT_STATUSES.has(parent.status)) {
    refuseHelper(CLIENT_ERROR_CODES.sessionClosed, `the parent worker is ${parent.status}`);
  }
  if (parent.runEpoch !== input.parentRunEpoch) {
    refuseHelper(
      CLIENT_ERROR_CODES.staleRunEpoch,
      `the parent worker is on run ${parent.runEpoch}`,
    );
  }
  const now = input.now ?? Date.now();
  const id = `hs_${randomUUID()}`;
  const dispatchClientMessageId = `${parent.id}:${input.helperKey}`;
  const existing = db
    .select()
    .from(session)
    .where(
      and(
        eq(session.teamId, parent.teamId),
        eq(session.kind, 'helper'),
        eq(session.dispatchClientMessageId, dispatchClientMessageId),
      ),
    )
    .get();
  if (existing !== undefined) {
    return { session: existing, created: false };
  }
  const limit = Math.max(1, resolveMaxRunningHelpers(input.maxRunningHelpers));
  const runningCount = db
    .select({ id: session.id })
    .from(session)
    .where(
      and(
        eq(session.teamId, parent.teamId),
        eq(session.kind, 'helper'),
        eq(session.machineId, input.machineId),
        inArray(session.status, [...ACTIVE_HELPER_SLOT_STATUSES]),
        isNull(session.queuedAt),
      ),
    )
    .all().length;
  const queuedAt = runningCount >= limit ? now : null;
  db.insert(session)
    .values({
      id,
      teamId: parent.teamId,
      kind: 'helper',
      runtime: input.runtime,
      runtimeSessionId: input.runtimeSessionId ?? null,
      machineId: parent.machineId,
      projectId: parent.projectId,
      parentSessionId: parent.id,
      workspaceMode: input.workspaceMode,
      sharedWrite: false,
      queuedAt,
      dispatchClientMessageId,
      status: 'opening',
      runEpoch: parent.runEpoch,
      nextGlobalSeq: 1,
      epochCursors: {},
      checkpointEveryRecords: DEFAULT_CHECKPOINT_EVERY_RECORDS,
      disposeAfterIdleMs: null,
      dispatchLossCount: 0,
      createdAt: now,
      updatedAt: now,
      closedAt: null,
      ship: null,
    })
    .onConflictDoNothing({
      target: [session.teamId, session.kind, session.dispatchClientMessageId],
    })
    .run();
  const row = db
    .select()
    .from(session)
    .where(
      and(
        eq(session.teamId, parent.teamId),
        eq(session.kind, 'helper'),
        eq(session.dispatchClientMessageId, dispatchClientMessageId),
      ),
    )
    .get();
  if (row === undefined) throw new Error(`helper of ${parent.id} was not stored`);
  return { session: row, created: row.id === id };
}

type HelperRow = Pick<typeof session.$inferSelect, 'id' | 'status'>;

function settledHelperStatus(status: string): 'completed' | 'failed' | 'interrupted' {
  if (status === 'warm_idle') return 'completed';
  return status === 'needs_attention' ? 'failed' : 'interrupted';
}

function settleHelpers(db: Db, helpers: readonly HelperRow[], now: number): void {
  for (const helper of helpers) {
    db.update(session)
      .set({
        status: settledHelperStatus(helper.status),
        queuedAt: null,
        closedAt: now,
        updatedAt: now,
      })
      .where(and(eq(session.id, helper.id), eq(session.status, helper.status as 'active')))
      .run();
  }
}

export function reconcileHelperSessions(
  db: Db,
  isMachineConnected: (machineId: string) => boolean,
  now = Date.now(),
): readonly string[] {
  const changed = new Set<string>();
  const parent = alias(session, 'parent');
  const rows = db
    .select({
      id: session.id,
      teamId: session.teamId,
      status: session.status,
      runEpoch: session.runEpoch,
      machineId: session.machineId,
      parentStatus: parent.status,
      parentEpoch: parent.runEpoch,
    })
    .from(session)
    .leftJoin(parent, eq(parent.id, session.parentSessionId))
    .where(and(eq(session.kind, 'helper'), inArray(session.status, [...LIVE_HELPER_STATUSES])))
    .all();
  for (const row of rows) {
    const away = row.machineId === null || !isMachineConnected(row.machineId);
    const over =
      row.parentStatus === null ||
      row.parentEpoch !== row.runEpoch ||
      (row.parentStatus !== 'stopping' && STOPPED_PARENT_STATUSES.has(row.parentStatus)) ||
      (away && row.parentStatus === 'completed');
    if (over) {
      settleHelpers(db, [row], now);
    } else if (away && (row.status === 'opening' || row.status === 'active')) {
      db.update(session)
        .set({ status: 'parked_offline', updatedAt: now })
        .where(and(eq(session.id, row.id), eq(session.status, row.status)))
        .run();
    } else continue;
    if (row.machineId !== null) {
      promoteNextQueuedHelper(db, { teamId: row.teamId, machineId: row.machineId, now });
      notifyHelperSlotChange(db, row.machineId);
    }
    changed.add(row.teamId);
  }
  return [...changed];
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
 * - Marks any pending reports for that parent as `undelivered_parent_stopped`.
 */
export function cascadeStopHelpersForParent(
  db: Db,
  parentSessionId: string,
  now = Date.now(),
): { readonly stoppedHelperIds: readonly string[]; readonly suppressedReports: number } {
  const activeHelpers = db
    .select({ id: session.id, status: session.status })
    .from(session)
    .where(
      and(
        eq(session.kind, 'helper'),
        eq(session.parentSessionId, parentSessionId),
        inArray(session.status, [...LIVE_HELPER_STATUSES]),
      ),
    )
    .all();

  const stoppedHelperIds = activeHelpers.map((row) => row.id);
  if (stoppedHelperIds.length > 0) {
    settleHelpers(db, activeHelpers, now);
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
