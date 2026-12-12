import type {
  ChiefGetResponse,
  ChiefOrchestration,
  ChiefOutage,
  ChiefThread,
  ChiefWatch,
} from '@cairn/shared';
import { orchestratedTodoIdOf } from '@cairn/shared';
import { and, asc, desc, eq, inArray, isNull, like, notLike, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { chief, chiefThread, coordinatorInput, machine, todo } from '../../db/schema.js';
import { notChiefSideThread } from '../chief-rows.js';
import { type ChiefDeps, ensureChief, type ThreadRow } from '../chief-store.js';
import { chiefPendingMessages, chiefWaitingRerun, hasRunningChiefTurn } from '../chief-turns.js';
import {
  channelUsageSummary,
  coordinatorRunsOnPi,
  lastTurnContext,
} from '../coordinator-context.js';
import {
  antigravityUsable,
  antigravityUsesHostLogin,
  runtimeGatePasses,
} from '../dispatch-eligibility.js';
import { coordinatorProfile } from '../routing-rules.js';
import { coordinatorRecordOf, getChiefThread, toChiefRecord, turnErrorOf } from './helpers.js';

function refreshWatches(deps: ChiefDeps, watches: ChiefWatch[]): ChiefWatch[] {
  return watches.map((w) => {
    const todoRow = deps.db
      .select({ phase: todo.phase })
      .from(todo)
      .where(eq(todo.id, w.todoId))
      .get();
    return todoRow ? { ...w, phase: todoRow.phase } : w;
  });
}

function chiefOrchestration(deps: ChiefDeps, teamId: string): ChiefGetResponse['orchestration'] {
  // Pending/consumed coordinator inputs replace the retired chief step queue as the source of
  // queued and running Coordinator turns.
  const rows = deps.db
    .select({ state: coordinatorInput.state, activeRun: chiefThread.activeRun })
    .from(coordinatorInput)
    .innerJoin(chiefThread, eq(chiefThread.id, coordinatorInput.threadId))
    .where(
      and(
        eq(chiefThread.teamId, teamId),
        notLike(chiefThread.id, 'chief-memory-%'),
        inArray(coordinatorInput.state, ['pending', 'consumed']),
      ),
    )
    .all();
  const agentRow = coordinatorProfile(deps.db, teamId);
  const home = agentRow?.machineId ?? null;
  const counts = new Map<string, { running: number; waiting: number }>();
  const bump = (machineId: string): { running: number; waiting: number } => {
    let entry = counts.get(machineId);
    if (entry === undefined) {
      entry = { running: 0, waiting: 0 };
      counts.set(machineId, entry);
    }
    return entry;
  };
  for (const row of rows) {
    if (home === null) continue;
    if (row.state === 'consumed' || row.activeRun !== null) {
      bump(home).running += 1;
      continue;
    }
    const machineRow = deps.db.select().from(machine).where(eq(machine.id, home)).get();
    const offline = machineRow === undefined || !machineRow.online;
    if (
      !offline &&
      runtimeGatePasses(machineRow, agentRow?.provider, antigravityUsesHostLogin(deps.db, teamId))
    )
      continue;
    bump(home).waiting += 1;
  }
  return {
    homeMachineId: home,
    activity: [...counts.entries()].map(([machineId, { running, waiting }]) => ({
      machineId,
      running,
      waiting,
    })),
  };
}

function outageModel(
  profile: { provider: string | null; modelId: string | null } | null,
): string | null {
  if (profile?.modelId != null) return profile.modelId;
  return profile?.provider ?? null;
}

function chiefOutage(db: Db, chiefId: string, threadId: string | null = null): ChiefOutage | null {
  const chiefRow = db.select().from(chief).where(eq(chief.id, chiefId)).get();
  if (chiefRow === undefined) return null;
  const threadRow =
    threadId === null
      ? undefined
      : db.select().from(chiefThread).where(eq(chiefThread.id, threadId)).get();
  const profile = coordinatorProfile(
    db,
    chiefRow.teamId,
    threadRow?.projectId ?? null,
    threadRow?.id ?? null,
  );
  const model = outageModel(profile);
  if (profile?.provider === 'antigravity' && !antigravityUsable(db, chiefRow.teamId)) {
    return { reason: 'subscription', model, retryAt: null };
  }
  const home = profile?.machineId ?? null;
  if (home !== null) {
    const machineRow = db.select().from(machine).where(eq(machine.id, home)).get();
    if (
      machineRow === undefined ||
      machineRow.retiredAt !== null ||
      !machineRow.online ||
      !runtimeGatePasses(
        machineRow,
        profile?.provider,
        antigravityUsesHostLogin(db, chiefRow.teamId),
      )
    ) {
      return { reason: 'runner-offline', model, retryAt: null };
    }
  }
  const turnError = threadRow === undefined ? null : turnErrorOf(db, threadRow.id);
  if (turnError !== null && /rate.?limit|quota|usage limit/i.test(turnError)) {
    return { reason: 'quota', model, retryAt: null };
  }
  return null;
}

export function getChiefEnvelope(
  deps: ChiefDeps,
  teamId: string,
  threadId?: string,
): Omit<ChiefGetResponse, 'conversationModel'> {
  const row = ensureChief(deps, teamId);
  const threadRow = threadId === undefined ? null : getChiefThread(deps, threadId);
  const agentRow = coordinatorProfile(
    deps.db,
    teamId,
    threadRow?.projectId ?? null,
    threadRow?.id ?? null,
  );
  return {
    chief: toChiefRecord(row, agentRow),
    agentActor: agentRow ? coordinatorRecordOf(agentRow) : null,
    context: coordinatorRunsOnPi() ? lastTurnContext(deps.db, row, threadId) : null,
    usage: channelUsageSummary(deps.db, row, threadId),
    watches: refreshWatches(deps, row.watches),
    wakes: row.wakes,
    orchestration: chiefOrchestration(deps, teamId),
    outage: chiefOutage(deps.db, row.id, threadRow?.id ?? null),
  };
}

export function toChiefThreadRecord(row: ThreadRow): ChiefThread {
  return {
    id: row.id,
    chiefId: row.chiefId,
    userId: row.userId,
    teamId: row.teamId,
    projectId: row.projectId,
    title: row.title,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    lastTurnAt: row.lastTurnAt,
    session: { runtime: 'pi', id: row.sessionId, openedAt: row.sessionOpenedAt },
    pendingSessionResumeAt: row.pendingSessionResumeAt,
    toolDefHashes: row.toolDefHashes,
    toolResultHashes: row.toolResultHashes,
    activeRun: row.activeRun,
  };
}

export function toLiveChiefThreadRecord(db: Db, _teamId: string, row: ThreadRow): ChiefThread {
  return {
    ...toChiefThreadRecord(row),
    turnRunning: hasRunningChiefTurn(db, row.id),
    waitingRerun: chiefWaitingRerun(db, row.id),
  };
}

export function retryableGreetingStep(
  _deps: ChiefDeps,
  _thread: ThreadRow,
): { id: string; prompt: string } | undefined {
  // Greeting retry depended on the failed/pending state of the retired chief step row. That state
  // is gone, so a greeting is no longer retryable through this path.
  return undefined;
}

type OrchestrationStepRow = { id: string; status: string; prompt: string | null };

const ORCHESTRATION_SCAN_BATCH = 8;
export const ORCHESTRATE_REQUEST_MARK = '\n\n编排请求：[';

function latestOrchestrationStep(db: Db, threadId: string): OrchestrationStepRow | undefined {
  const candidates = db
    .select({
      id: coordinatorInput.stepId,
      state: coordinatorInput.state,
      prompt: coordinatorInput.content,
    })
    .from(coordinatorInput)
    .where(
      and(
        eq(coordinatorInput.threadId, threadId),
        like(coordinatorInput.content, `%${ORCHESTRATE_REQUEST_MARK}%`),
      ),
    )
    .orderBy(desc(coordinatorInput.createdAt), sql`rowid desc`);
  for (let offset = 0; ; offset += ORCHESTRATION_SCAN_BATCH) {
    const batch = candidates.limit(ORCHESTRATION_SCAN_BATCH).offset(offset).all();
    const found = batch.find((row) => orchestratedTodoIdOf(row.prompt) !== null);
    if (found !== undefined) return { ...found, status: found.state };
    if (batch.length < ORCHESTRATION_SCAN_BATCH) return undefined;
  }
}

const ORCHESTRATION_STATE_OF_STATUS: Partial<Record<string, ChiefOrchestration['state']>> = {
  pending: 'queued',
  consumed: 'running',
  released: 'failed',
};

function orchestrationOf(
  db: Db,
  latest: OrchestrationStepRow | undefined,
): ChiefOrchestration | null {
  if (latest === undefined) return null;
  const todoId = orchestratedTodoIdOf(latest.prompt);
  const state = ORCHESTRATION_STATE_OF_STATUS[latest.status];
  if (todoId === null || state === undefined) return null;
  return { todoId, state, error: state === 'failed' ? turnErrorOf(db, latest.id) : null };
}

export function chiefThreadView(deps: ChiefDeps, teamId: string, r: ThreadRow): ChiefThread {
  const record = {
    ...toLiveChiefThreadRecord(deps.db, teamId, r),
    pending: chiefPendingMessages(deps.db, r.id),
  };
  const latest = deps.db
    .select({ id: coordinatorInput.stepId })
    .from(coordinatorInput)
    .where(eq(coordinatorInput.threadId, r.id))
    .orderBy(desc(coordinatorInput.createdAt), sql`rowid desc`)
    .limit(1)
    .get();
  return {
    ...record,
    archived: r.archivedAt !== null,
    lastTurnError: latest === undefined ? null : turnErrorOf(deps.db, latest.id),
    retryGreetingStepId: null,
    orchestration: orchestrationOf(deps.db, latestOrchestrationStep(deps.db, r.id)),
  };
}

export function listChiefThreads(deps: ChiefDeps, teamId: string): ChiefThread[] {
  const chiefRow = ensureChief(deps, teamId);
  return deps.db
    .select()
    .from(chiefThread)
    .where(
      and(
        eq(chiefThread.chiefId, chiefRow.id),
        notChiefSideThread(chiefRow.id),
        isNull(chiefThread.archivedAt),
      ),
    )
    .orderBy(sql`${chiefThread.projectId} is not null`, asc(chiefThread.createdAt))
    .all()
    .map((row) => chiefThreadView(deps, teamId, row));
}
