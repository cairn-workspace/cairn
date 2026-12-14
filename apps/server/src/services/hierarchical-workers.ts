import { randomUUID } from 'node:crypto';
import type {
  AgentProfileRole,
  HarnessRuntime,
  HelperPolicy,
  HelperReportDeliveryState,
  HelperReportOutcome,
  HelperWorkspaceMode,
} from '@cairn/shared';
import { and, asc, eq, inArray, isNotNull, or } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { agentProfile, helperReport, session } from '../db/schema.js';

const GIB = 1024 * 1024 * 1024;
const ACTIVE_HELPER_STATUSES = ['opening', 'active', 'stopping', 'waiting_question'] as const;
const TERMINAL_PARENT_STATUSES = ['completed', 'failed', 'interrupted', 'disposed'] as const;

/**
 * Per-runner concurrent helper capacity formula from docs/design/hierarchical-workers-2026-12-12.md §3.5:
 * `max(2, min(floor(cpuCores / 2), floor(totalMemoryBytes / 2GiB)))`.
 * Worker sessions themselves do not consume this budget.
 */
export function computeRunnerHelperLimit(cpuCores: number, totalMemoryBytes: number): number {
  const safeCores = Number.isFinite(cpuCores) && cpuCores > 0 ? Math.floor(cpuCores / 2) : 2;
  const safeMem =
    Number.isFinite(totalMemoryBytes) && totalMemoryBytes > 0
      ? Math.floor(totalMemoryBytes / (2 * GIB))
      : 2;
  return Math.max(2, Math.min(safeCores, safeMem));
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
  if (input.isMeteredApiKey && !input.meteredApproved) {
    return {
      outcome: 'rejected',
      code: 'needs_owner',
      reason: 'metered API key helpers require owner approval or a meteredApproved profile',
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

/**
 * Round-robin dequeue across parent Workers on a Runner (§3.5):
 * prevents one Worker with many queued helpers from starving other Workers.
 */
export function dequeueNextHelperForMachine(
  db: Db,
  teamId: string,
  machineId: string,
  lastServedParentSessionId: string | null,
  now = Date.now(),
): { readonly helperSessionId: string; readonly parentSessionId: string } | null {
  const queued = db
    .select({
      id: session.id,
      parentSessionId: session.parentSessionId,
      queuedAt: session.queuedAt,
    })
    .from(session)
    .where(
      and(
        eq(session.teamId, teamId),
        eq(session.kind, 'helper'),
        eq(session.machineId, machineId),
        eq(session.status, 'opening'),
        isNotNull(session.queuedAt),
      ),
    )
    .orderBy(asc(session.queuedAt), asc(session.id))
    .all();

  if (queued.length === 0) return null;

  // Group earliest queued helper per parent in FIFO order of each parent's first queued item.
  const firstByParent = new Map<string, (typeof queued)[number]>();
  for (const row of queued) {
    const parentKey = row.parentSessionId ?? '';
    if (!firstByParent.has(parentKey)) firstByParent.set(parentKey, row);
  }
  const parentOrder = [...firstByParent.keys()];
  let chosenParent = parentOrder[0];
  if (chosenParent === undefined) return null;
  if (lastServedParentSessionId !== null && parentOrder.length > 1) {
    const idx = parentOrder.indexOf(lastServedParentSessionId);
    if (idx !== -1) {
      const nextParent = parentOrder[(idx + 1) % parentOrder.length];
      if (nextParent !== undefined) chosenParent = nextParent;
    }
  }
  const chosen = firstByParent.get(chosenParent);
  if (!chosen) return null;
  db.update(session)
    .set({ status: 'active', queuedAt: null, updatedAt: now })
    .where(eq(session.id, chosen.id))
    .run();

  return {
    helperSessionId: chosen.id,
    parentSessionId: chosen.parentSessionId ?? '',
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

export function markHelperReportDelivered(db: Db, reportId: string, now = Date.now()): void {
  db.update(helperReport)
    .set({ deliveryState: 'delivered', deliveredAt: now })
    .where(eq(helperReport.id, reportId))
    .run();
}

/**
 * Coordinator wake-up & warm-idle gate (§3.7):
 * A Worker with any running/queued helper or any pending undelivered helper report
 * MUST NOT wake the Coordinator or be recycled to `warm_idle`.
 */
export function canWakeCoordinatorForWorker(db: Db, workerSessionId: string): boolean {
  const activeHelper = db
    .select({ id: session.id })
    .from(session)
    .where(
      and(
        eq(session.kind, 'helper'),
        eq(session.parentSessionId, workerSessionId),
        inArray(session.status, [...ACTIVE_HELPER_STATUSES]),
      ),
    )
    .get();
  if (activeHelper !== undefined) return false;

  const pendingReport = db
    .select({ id: helperReport.id })
    .from(helperReport)
    .where(
      and(
        eq(helperReport.parentSessionId, workerSessionId),
        eq(helperReport.deliveryState, 'pending'),
      ),
    )
    .get();
  return pendingReport === undefined;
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

export interface UpsertAgentProfileInput {
  readonly teamId: string;
  readonly name: string;
  readonly runtime: HarnessRuntime;
  readonly model?: string | null;
  readonly effort?: string | null;
  readonly accountId?: string | null;
  readonly notes?: string;
  readonly roles: readonly AgentProfileRole[];
  readonly meteredApproved?: boolean;
  readonly now?: number;
}

export function upsertAgentProfile(db: Db, input: UpsertAgentProfileInput): string {
  const now = input.now ?? Date.now();
  const existing = db
    .select({ id: agentProfile.id })
    .from(agentProfile)
    .where(and(eq(agentProfile.teamId, input.teamId), eq(agentProfile.name, input.name)))
    .get();

  if (existing !== undefined) {
    db.update(agentProfile)
      .set({
        runtime: input.runtime,
        model: input.model ?? null,
        effort: input.effort ?? null,
        accountId: input.accountId ?? null,
        notes: input.notes ?? '',
        roles: [...input.roles],
        meteredApproved: input.meteredApproved ? 1 : 0,
        updatedAt: now,
      })
      .where(eq(agentProfile.id, existing.id))
      .run();
    return existing.id;
  }

  const id = `ap_${randomUUID()}`;
  db.insert(agentProfile)
    .values({
      id,
      teamId: input.teamId,
      name: input.name,
      runtime: input.runtime,
      model: input.model ?? null,
      effort: input.effort ?? null,
      accountId: input.accountId ?? null,
      notes: input.notes ?? '',
      roles: [...input.roles],
      meteredApproved: input.meteredApproved ? 1 : 0,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  return id;
}

export interface AgentProfileRecord {
  readonly id: string;
  readonly teamId: string;
  readonly name: string;
  readonly runtime: HarnessRuntime;
  readonly model: string | null;
  readonly effort: string | null;
  readonly accountId: string | null;
  readonly notes: string;
  readonly roles: readonly AgentProfileRole[];
  readonly meteredApproved: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
}

function toAgentProfileRecord(row: typeof agentProfile.$inferSelect): AgentProfileRecord {
  return {
    id: row.id,
    teamId: row.teamId,
    name: row.name,
    runtime: row.runtime,
    model: row.model ?? null,
    effort: row.effort ?? null,
    accountId: row.accountId ?? null,
    notes: row.notes,
    roles: [...row.roles],
    meteredApproved: Boolean(row.meteredApproved),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function listAgentProfiles(
  db: Db,
  teamId: string,
  role?: AgentProfileRole,
): AgentProfileRecord[] {
  const rows = db
    .select()
    .from(agentProfile)
    .where(eq(agentProfile.teamId, teamId))
    .orderBy(asc(agentProfile.name))
    .all();
  const records = rows.map(toAgentProfileRecord);
  return role === undefined ? records : records.filter((record) => record.roles.includes(role));
}

export function getAgentProfile(
  db: Db,
  teamId: string,
  idOrName: string,
): AgentProfileRecord | null {
  const row = db
    .select()
    .from(agentProfile)
    .where(
      and(
        eq(agentProfile.teamId, teamId),
        or(eq(agentProfile.id, idOrName), eq(agentProfile.name, idOrName)),
      ),
    )
    .get();
  return row === undefined ? null : toAgentProfileRecord(row);
}

export function updateAgentProfileById(
  db: Db,
  teamId: string,
  id: string,
  patch: Partial<Omit<UpsertAgentProfileInput, 'teamId'>>,
): AgentProfileRecord | null {
  const existing = db
    .select()
    .from(agentProfile)
    .where(and(eq(agentProfile.teamId, teamId), eq(agentProfile.id, id)))
    .get();
  if (existing === undefined) return null;

  const updates: Partial<typeof agentProfile.$inferInsert> = {
    updatedAt: patch.now ?? Date.now(),
  };
  if (patch.name !== undefined) updates.name = patch.name;
  if (patch.runtime !== undefined) updates.runtime = patch.runtime;
  if (patch.model !== undefined) updates.model = patch.model ?? null;
  if (patch.effort !== undefined) updates.effort = patch.effort ?? null;
  if (patch.accountId !== undefined) updates.accountId = patch.accountId ?? null;
  if (patch.notes !== undefined) updates.notes = patch.notes;
  if (patch.roles !== undefined) updates.roles = [...patch.roles];
  if (patch.meteredApproved !== undefined) updates.meteredApproved = patch.meteredApproved ? 1 : 0;

  db.update(agentProfile)
    .set(updates)
    .where(and(eq(agentProfile.teamId, teamId), eq(agentProfile.id, id)))
    .run();

  const updated = db
    .select()
    .from(agentProfile)
    .where(and(eq(agentProfile.teamId, teamId), eq(agentProfile.id, id)))
    .get();
  return updated === undefined ? null : toAgentProfileRecord(updated);
}

export function deleteAgentProfile(db: Db, teamId: string, id: string): boolean {
  const result = db
    .delete(agentProfile)
    .where(and(eq(agentProfile.teamId, teamId), eq(agentProfile.id, id)))
    .run();
  return result.changes > 0;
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
    '- Call `list_helper_options` first to inspect installed and signed-in runtimes, models, team profiles, and remaining Runner capacity.',
    '- Use `call_helper` with `workspace: "shared"` for convention read-only (`约定只读`) inspection or code review on your worktree; never ask a shared helper to modify files.',
    '- Use `call_helper` with `workspace: "own"` when a helper needs to edit code or write tests. Commit your work first (or pass `includeUncommitted: true`) and merge finished helper branches yourself via `merge_helper`.',
    '- Helpers cannot spawn nested helpers (depth 1) and never replace the Coordinator. Answer helper questions with `answer_helper`, inspect reports, and report final results to the Coordinator.',
  ].join('\n');
}

export const COORDINATOR_HELPER_BOUNDARY_NOTE =
  'Select Worker profiles via `list_profiles` and `dispatch_task({ profile, helperPolicy })`, and split large cross-machine work into sibling top-level tasks. Workers manage their own helpers via `call_helper`; never manage helpers, merge helper branches, or expand helper details unless asked (keep helper mentions to one brief clause; use `inspect_task` for detail).';
