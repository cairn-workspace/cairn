import { randomUUID } from 'node:crypto';
import { supportsSubagentsForRole } from '@cairn/oar-runtime';
import type {
  HarnessRuntime,
  HelperPolicy,
  HelperReportDeliveryState,
  HelperReportOutcome,
  HelperWorkspaceMode,
  MachineCapabilities,
} from '@cairn/shared';
import {
  accountVendorOfHarnessRuntime,
  CLIENT_ERROR_CODES,
  DEFAULT_CHECKPOINT_EVERY_RECORDS,
  ENDED_OAR_SESSION_STATUSES,
  NON_ENDED_OAR_SESSION_STATUSES,
  STOPPED_PARENT_OAR_STATUSES,
  TURN_RUNNING_OAR_SESSION_STATUSES,
} from '@cairn/shared';
import { and, asc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';
import type { Db } from '../../db/client.js';
import {
  helperReport,
  oarSessionFollowup,
  PENDING_FOLLOWUP_STATES,
  session,
} from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import {
  chooseRunnerVendorAccount,
  isRunnerVendorAccountUsable,
} from '../../machines/runner-account-eligibility.js';
import { type SessionStatus, writeSessionStatus } from './session-writers.js';

export const DEFAULT_MAX_RUNNING_HELPERS = 4;
const ACTIVE_HELPER_SLOT_STATUSES = [...TURN_RUNNING_OAR_SESSION_STATUSES, 'stopping'] as const;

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
      (STOPPED_PARENT_OAR_STATUSES as readonly string[]).includes(parent.status) ||
      (ENDED_OAR_SESSION_STATUSES as readonly string[]).includes(parent.status)
    ) {
      const cancelled = writeSessionStatus(db, {
        sessionId: candidate.id,
        status: 'interrupted',
        allowedFromStatuses: ['opening'],
        requireQueuedAtNotNull: true,
        closedAt: now,
        updatedAt: now,
        extra: { queuedAt: null },
      });
      if (cancelled > 0) cancelledHelperIds.push(candidate.id);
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
  readonly workspaceMode?: HelperWorkspaceMode | undefined;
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
  const parentDepth = parent.parentSessionId !== null ? 1 : 0;
  if (!supportsSubagentsForRole(parent.kind, parentDepth)) {
    refuseHelper('helper_depth_limit', 'only a worker can start helpers');
  }
  if ((STOPPED_PARENT_OAR_STATUSES as readonly string[]).includes(parent.status)) {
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
      workspaceMode: input.workspaceMode ?? 'own',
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
    writeSessionStatus(db, {
      sessionId: helper.id,
      status: settledHelperStatus(helper.status),
      allowedFromStatuses: [helper.status as SessionStatus],
      closedAt: now,
      updatedAt: now,
      extra: { queuedAt: null },
    });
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
    .where(
      and(eq(session.kind, 'helper'), inArray(session.status, [...NON_ENDED_OAR_SESSION_STATUSES])),
    )
    .all();
  for (const row of rows) {
    const away = row.machineId === null || !isMachineConnected(row.machineId);
    const over =
      row.parentStatus === null ||
      row.parentEpoch !== row.runEpoch ||
      (row.parentStatus !== 'stopping' &&
        (STOPPED_PARENT_OAR_STATUSES as readonly string[]).includes(row.parentStatus)) ||
      (away && row.parentStatus === 'completed');
    if (over) {
      settleHelpers(db, [row], now);
    } else if (away && (row.status === 'opening' || row.status === 'active')) {
      writeSessionStatus(db, {
        sessionId: row.id,
        status: 'parked_offline',
        allowedFromStatuses: [row.status],
        updatedAt: now,
      });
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
    parent === undefined ||
    (ENDED_OAR_SESSION_STATUSES as readonly string[]).includes(parent.status);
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
        inArray(session.status, [...NON_ENDED_OAR_SESSION_STATUSES]),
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
          inArray(oarSessionFollowup.state, [...PENDING_FOLLOWUP_STATES]),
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

export function resolveHelperInheritedAccountId(input: {
  readonly runnerId: string;
  readonly capabilities: MachineCapabilities | null | undefined;
  readonly parentRuntime: HarnessRuntime;
  readonly parentAccountId: string | undefined;
  readonly helperRuntime: HarnessRuntime;
  readonly switchesAccounts: boolean;
  readonly now?: number | undefined;
}): string | undefined {
  const helperVendor = accountVendorOfHarnessRuntime(input.helperRuntime);
  if (helperVendor === null) return undefined;
  const vendorState = input.capabilities?.accounts?.[helperVendor];
  if (vendorState === undefined || vendorState.accounts.length === 0) return undefined;

  const now = input.now ?? Date.now();
  const scope = { vendor: helperVendor };
  const parentVendor = accountVendorOfHarnessRuntime(input.parentRuntime);
  const trimmedParentAccountId = input.parentAccountId?.trim() || undefined;
  if (parentVendor === helperVendor && trimmedParentAccountId !== undefined) {
    const parentEntry = vendorState.accounts.find((entry) => entry.id === trimmedParentAccountId);
    if (
      parentEntry !== undefined &&
      !parentEntry.paused &&
      isRunnerVendorAccountUsable(parentEntry, now, scope)
    ) {
      return parentEntry.id;
    }
  }

  const chosen = chooseRunnerVendorAccount(vendorState, {
    now,
    scope,
    role: 'worker',
    machineId: input.runnerId,
    ...(input.switchesAccounts ? {} : { selectionMode: 'manual' as const }),
  });
  return chosen?.id ?? vendorState.activeAccountId ?? undefined;
}
