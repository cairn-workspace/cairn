import {
  ASK_USER_QUESTION_KIND,
  isEndedPhase,
  type NeedsYouReason,
  orchestratedTodoIdOf,
  type StepKind,
  TODO_PHASE_CONTRACT,
  type TodoOwner,
  type TodoSection,
} from '@cairn/shared';
import { and, eq, inArray, isNull, like, or, type SQL, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import {
  build,
  chiefThread,
  coordinatorInput,
  dueEvent,
  message,
  session,
  todo,
} from '../db/schema.js';
import { nowMs } from '../lib/ids.js';
import { parseChiefTrigger } from './chief-store.js';
import { liveCoordinatorInputs } from './coordinator-inputs.js';
import { automaticRetryOwed } from './retry-policy.js';

type TodoRow = typeof todo.$inferSelect;
type StepRow = {
  id: string;
  buildId: string;
  kind: StepKind;
  status: string;
  prompt: string | null;
  holdReason: string | null;
  createdAt: number;
};

export type CoordinatorReason = 'failed' | 'blocked';

export type Ownership =
  | { owner: 'owner'; reason: Exclude<NeedsYouReason, 'handoff'>; workKey: string }
  | { owner: 'owner'; reason: 'handoff'; from: CoordinatorReason; workKey: string }
  | { owner: 'coordinator'; reason: CoordinatorReason; workKey: string };

export const COORDINATOR_TURN_DEADLINE_MS = 30 * 60 * 1000;

export const OWNERSHIP_HANDOFF_KIND = 'ownership-handoff';

export function ownershipHandoffEventId(stepId: string): string {
  return `ownership-handoff:${stepId}`;
}

function isEndedStepStatus(status: string): boolean {
  return status === 'done' || status === 'failed' || status === 'stopped';
}

const PENDING_QUESTION: SQL = sql`json_extract(${message.content}, '$.kind') = ${ASK_USER_QUESTION_KIND} and json_extract(${message.content}, '$.status') = 'pending'`;

export const HAS_PENDING_QUESTION: SQL = sql`exists (select 1 from ${message} where ${message.conversationId} = ${todo.latestBuildId} and ${PENDING_QUESTION})`;

export const OWNED_CANDIDATE: SQL = and(
  isNull(todo.archivedAt),
  or(inArray(todo.phase, ['confirm', 'needs_input', 'failed']), HAS_PENDING_QUESTION),
) as SQL;

function pendingQuestionIds(db: Db, buildId: string): string[] {
  return db
    .select({ id: message.id })
    .from(message)
    .where(and(eq(message.conversationId, buildId), PENDING_QUESTION))
    .all()
    .map((row) => row.id)
    .sort();
}

function phaseWork(row: TodoRow): string {
  return `${row.latestBuildId ?? ''}:${row.phaseAt}`;
}

const SETTLED_FAILED_OAR_SESSION_STATUSES: ReadonlySet<string> = new Set([
  'failed',
  'interrupted',
  'disposed',
]);

function failedOwnership(db: Db, row: TodoRow): Ownership | null {
  if (row.latestBuildId === null) return null;
  const workerSession = db
    .select({ status: session.status })
    .from(session)
    .where(and(eq(session.id, row.latestBuildId), eq(session.kind, 'worker')))
    .get();
  if (
    workerSession !== undefined &&
    !SETTLED_FAILED_OAR_SESSION_STATUSES.has(workerSession.status)
  ) {
    return null;
  }
  const buildRow = db.select().from(build).where(eq(build.id, row.latestBuildId)).get();
  if (buildRow !== undefined) {
    if (automaticRetryOwed(db, buildRow)) return null;
  } else if (workerSession === undefined) {
    return null;
  }
  return { owner: 'coordinator', reason: 'failed', workKey: `failed:${phaseWork(row)}` };
}

type TurnState = 'running' | 'ended' | 'never-started';

const OWNERSHIP_WAKE_TRIGGERS: Record<CoordinatorReason, string> = {
  blocked: 'wake',
  failed: 'failed',
};

function liveInputStepRow(input: typeof coordinatorInput.$inferSelect, active: boolean): StepRow {
  return {
    id: input.stepId,
    buildId: input.threadId,
    kind: 'chief',
    status: active && input.kind === 'initial' ? 'claimed' : 'pending',
    prompt: input.content,
    holdReason: null,
    createdAt: input.createdAt,
  };
}

export function liveOwnershipWakes(db: Db, todoId: string): StepRow[] {
  const marker = `%provenance=watch:${todoId}%`;
  const candidates = db
    .select()
    .from(coordinatorInput)
    .where(
      and(
        inArray(coordinatorInput.state, ['pending', 'consumed']),
        eq(coordinatorInput.kind, 'initial'),
        like(coordinatorInput.content, marker),
      ),
    )
    .all();
  const out: StepRow[] = [];
  for (const threadId of [...new Set(candidates.map((row) => row.threadId))]) {
    const live = liveCoordinatorInputs(db, threadId);
    for (const { input, active } of live) {
      if (input.kind !== 'initial' || !candidates.some((row) => row.id === input.id)) continue;
      if (!input.content.includes(`provenance=watch:${todoId}`)) continue;
      out.push(liveInputStepRow(input, active));
    }
  }
  return out.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
}

export function adoptWakeStepId(db: Db, row: TodoRow, reason: CoordinatorReason): string | null {
  const trigger = OWNERSHIP_WAKE_TRIGGERS[reason];
  return (
    liveOwnershipWakes(db, row.id).find((wake) => parseChiefTrigger(wake.prompt) === trigger)?.id ??
    null
  );
}

function coordinatorTurnState(db: Db, row: TodoRow, workKey: string, now: number): TurnState {
  const turn = row.coordinatorTurn;
  if (turn === null || turn.workKey !== workKey) return 'running';
  const wake = liveOwnershipWakes(db, row.id).find((live) => live.id === turn.stepId);
  const liveSibling =
    wake === undefined || wake.status !== 'claimed'
      ? liveOwnershipWakes(db, row.id).some((live) => live.id !== turn.stepId)
      : false;
  if (wake === undefined || isEndedStepStatus(wake.status))
    return liveSibling ? 'running' : 'ended';
  if (wake.status === 'claimed') return 'running';
  if (now - wake.createdAt < COORDINATOR_TURN_DEADLINE_MS) return 'running';
  return liveSibling ? 'running' : 'never-started';
}

export function ownershipOf(db: Db, row: TodoRow, now = nowMs()): Ownership | null {
  const ownership = workOwnership(db, row);
  if (ownership?.owner !== 'coordinator') return ownership;
  if (coordinatorTurnState(db, row, ownership.workKey, now) === 'running') return ownership;
  return {
    owner: 'owner',
    reason: 'handoff',
    from: ownership.reason,
    workKey: `${ownership.workKey}:unclaimed`,
  };
}

function workOwnership(db: Db, row: TodoRow): Ownership | null {
  if (row.archivedAt !== null || row.supersededBy !== null || isEndedPhase(row.phase)) return null;
  const pending = row.latestBuildId === null ? [] : pendingQuestionIds(db, row.latestBuildId);
  if (pending.length > 0) {
    return {
      owner: 'owner',
      reason: 'question',
      workKey: `question:${row.latestBuildId}:${pending.join(',')}`,
    };
  }
  if (row.phase === 'confirm') {
    return { owner: 'owner', reason: 'confirm', workKey: `confirm:${phaseWork(row)}` };
  }
  if (row.phase === 'failed') return failedOwnership(db, row);
  return null;
}

export function ownerOf(db: Db, row: TodoRow): TodoOwner {
  return ownershipOf(db, row)?.owner ?? null;
}

export const TASKS_RECENT_MS = 7 * 24 * 60 * 60 * 1000;

export function activeOrchestrationTodoIds(db: Db, teamId?: string): Set<string> {
  const threadRows = db
    .select({ threadId: coordinatorInput.threadId, teamId: chiefThread.teamId })
    .from(coordinatorInput)
    .innerJoin(chiefThread, eq(chiefThread.id, coordinatorInput.threadId))
    .where(inArray(coordinatorInput.state, ['pending', 'consumed']))
    .all();
  const out = new Set<string>();
  const threadIds = [
    ...new Set(
      threadRows
        .filter((row) => teamId === undefined || row.teamId === teamId)
        .map((row) => row.threadId),
    ),
  ];
  for (const threadId of threadIds) {
    for (const { input } of liveCoordinatorInputs(db, threadId)) {
      if (input.kind !== 'initial') continue;
      const todoId = orchestratedTodoIdOf(input.content);
      if (todoId !== null) out.add(todoId);
    }
  }
  return out;
}

export function sectionOf(
  row: Pick<TodoRow, 'phase' | 'phaseAt' | 'archivedAt'>,
  ownership: Ownership | null,
  now = Date.now(),
  waitsOnBlockers = false,
  starting = false,
  waitingOnStep = false,
): TodoSection | null {
  const contractSection = TODO_PHASE_CONTRACT[row.phase].section;
  if (isEndedPhase(row.phase)) {
    return row.phaseAt >= now - TASKS_RECENT_MS ? contractSection : null;
  }
  if (row.archivedAt !== null) return null;
  if (contractSection === 'failed') return 'failed';
  if (ownership?.owner === 'owner') {
    return 'needs_input';
  }
  if (ownership === null && (waitsOnBlockers || waitingOnStep)) return 'up_next';
  return contractSection === 'up_next' && !starting ? 'up_next' : 'working';
}

export function rescheduleOwnershipHandoff(db: Db, fromStepId: string, toStepId: string): void {
  db.delete(dueEvent)
    .where(eq(dueEvent.id, ownershipHandoffEventId(fromStepId)))
    .run();
  const input = db
    .select({ createdAt: coordinatorInput.createdAt })
    .from(coordinatorInput)
    .where(and(eq(coordinatorInput.stepId, toStepId), eq(coordinatorInput.kind, 'initial')))
    .get();
  db.insert(dueEvent)
    .values({
      id: ownershipHandoffEventId(toStepId),
      kind: OWNERSHIP_HANDOFF_KIND,
      dueAt: (input?.createdAt ?? nowMs()) + COORDINATOR_TURN_DEADLINE_MS,
    })
    .onConflictDoNothing()
    .run();
}
