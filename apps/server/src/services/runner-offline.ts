import {
  parseLocalFolderActionInstruction,
  parseLocalMergeInstruction,
  RUNNER_OFFLINE_KIND,
  type RunnerOfflineContent,
  runnerOfflineContentSchema,
  type StepKind,
} from '@cairn/shared';
import { and, eq, inArray, like } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { type build, chiefMessage, machine, session, todo } from '../db/schema.js';
import { nowMs } from '../lib/ids.js';
import { type ChiefDeps, coordinatorThreadRow, ensureChief } from './chief.js';
import { requiredGithubPushRepoForStep } from './dispatch-eligibility.js';
import { projectOfTodo } from './git.js';
import { machineRowDisplayName } from './machine-display.js';
import { targetUnavailable, type WorkerStepFacts } from './machine-routing.js';
import { effectiveModel } from './model-fallback.js';
import { mergedCatalogModels } from './model-liveness.js';
import { profileForStep } from './routing-rules.js';
import { getTodo } from './todo-read.js';

export const RUNNER_OFFLINE_NOTICE_MS = 2 * 60_000;

const NOTICE_PREFIX = 'runner-offline-';

type MachineRow = typeof machine.$inferSelect;
interface PendingRow {
  stepRow: {
    kind: StepKind;
    prompt: string | null;
    fallback: {
      model: { provider: string; modelId: string } | null;
      tried: string[];
      zeroUsageRetried: boolean;
    } | null;
  };
  buildRow: typeof build.$inferSelect | null;
  todoRow: typeof todo.$inferSelect;
}

function noticeId(machineId: string): string {
  return `${NOTICE_PREFIX}${machineId}`;
}

interface NoticeRow {
  row: typeof chiefMessage.$inferSelect;
  content: RunnerOfflineContent;
}

function canonicalNotice(group: NoticeRow[], machineId: string): NoticeRow {
  const open = group.filter((entry) => entry.content.recoveredAt === null);
  const pool = open.length > 0 ? open : group;
  const stable = noticeId(machineId);
  return pool.reduce((best, entry) => {
    if (entry.row.id === stable) return entry;
    if (best.row.id === stable) return best;
    return entry.row.createdAt > best.row.createdAt ? entry : best;
  });
}

const OAR_WAITING_STATUSES = [
  'opening',
  'active',
  'stopping',
  'waiting_approval',
  'waiting_question',
  'needs_attention',
  'rate_limited',
  'parked_offline',
] as const;

function syntheticStep(): PendingRow['stepRow'] {
  return { kind: 'session', prompt: null, fallback: null };
}

// OAR sessions, not legacy step rows, are the work units waiting on a Runner.
function waitingByMachine(db: Db): Map<string, Map<string, PendingRow>> {
  const waiting = new Map<string, Map<string, PendingRow>>();
  const rows = db
    .select({ sessionRow: session, todoRow: todo })
    .from(session)
    .innerJoin(todo, eq(todo.latestBuildId, session.id))
    .where(and(eq(session.kind, 'worker'), inArray(session.status, [...OAR_WAITING_STATUSES])))
    .all();
  for (const row of rows) {
    if (row.sessionRow.machineId === null || row.todoRow.archivedAt !== null) continue;
    const forMachine = waiting.get(row.sessionRow.machineId) ?? new Map<string, PendingRow>();
    if (!forMachine.has(row.todoRow.id)) {
      forMachine.set(row.todoRow.id, {
        stepRow: syntheticStep(),
        buildRow: null,
        todoRow: row.todoRow,
      });
    }
    waiting.set(row.sessionRow.machineId, forMachine);
  }
  return waiting;
}

const OAR_WAITING_HOLD_STATUSES = new Set(['waiting_approval', 'waiting_question', 'rate_limited']);

function publishLinkedTodo(deps: ChiefDeps, sessionId: string): void {
  const linked = deps.db
    .select({ id: todo.id })
    .from(todo)
    .where(eq(todo.latestBuildId, sessionId))
    .get();
  const record = linked === undefined ? null : getTodo(deps, linked.id);
  if (record !== null) deps.hub.publishTodoDoc(record.teamId, record);
}

/** Park live OAR workers when their Runner is offline and resume parked workers on reconnect.
 *  Waiting/rate-limited sessions keep their truthful status across reconnect (rule 8 / s25). */
function reconcileOarOfflineSessions(deps: ChiefDeps, now: number): void {
  const rows = deps.db
    .select({ sessionRow: session, machineRow: machine })
    .from(session)
    .innerJoin(machine, eq(session.machineId, machine.id))
    .where(eq(session.kind, 'worker'))
    .all();
  for (const { sessionRow, machineRow } of rows) {
    // A warm worker lives in its runner's memory: offline means it is gone, not parked.
    if (sessionRow.status === 'warm_idle' && !machineRow.online) {
      deps.db
        .update(session)
        .set({ status: 'disposed', closedAt: sessionRow.closedAt ?? now, updatedAt: now })
        .where(and(eq(session.id, sessionRow.id), eq(session.status, 'warm_idle')))
        .run();
      continue;
    }
    if (
      [
        'completed',
        'failed',
        'disposed',
        'warm_idle',
        'stopping',
        'needs_attention',
        'interrupted',
      ].includes(sessionRow.status)
    )
      continue;
    // Keep waiting/rate_limited truthful; they are not "running" and must not be
    // flipped to active with a synthetic resume input on reconnect.
    if (OAR_WAITING_HOLD_STATUSES.has(sessionRow.status)) continue;
    if (!machineRow.online && sessionRow.status !== 'parked_offline') {
      const parked = deps.db
        .update(session)
        .set({ status: 'parked_offline', updatedAt: now })
        .where(and(eq(session.id, sessionRow.id), eq(session.status, sessionRow.status)))
        .run();
      if (parked.changes === 1) publishLinkedTodo(deps, sessionRow.id);
    }
    // Do not auto-resume parked_offline to active with synthetic input.
    // Presence reconciliation (b02) re-dispatches or resends based on held/bootId.
    // (leave parked_offline as-is when online)
  }
}

export function placementFactsOk(
  db: Db,
  row: PendingRow,
  target: MachineRow,
  now: number,
): boolean {
  const projectRow = projectOfTodo(db, row.todoRow);
  const localProject = projectRow?.repoKind === 'local';
  if (localProject) return false;
  const agentRow = profileForStep(db, row.todoRow, row.stepRow.kind);
  if (agentRow === null || agentRow.modelId == null) return false;
  const facts: WorkerStepFacts = {
    agentRow,
    model: effectiveModel(agentRow, row.stepRow),
    localProject,
    localMerge:
      parseLocalMergeInstruction(row.stepRow.prompt) !== null ||
      parseLocalFolderActionInstruction(row.stepRow.prompt) !== null,
    githubPushRepo: requiredGithubPushRepoForStep({
      project: projectRow,
      step: row.stepRow,
      todo: row.todoRow,
      agentTools: agentRow.tools,
    }),
  };
  return !targetUnavailable(
    db,
    target,
    row.todoRow.teamId,
    facts,
    mergedCatalogModels(row.todoRow.teamId),
    now,
  );
}

type TodoNoticeState = RunnerOfflineContent['todos'][number]['state'];

function linkedSession(db: Db, todoId: string) {
  return db
    .select({ status: session.status, machineId: session.machineId })
    .from(session)
    .innerJoin(todo, eq(todo.latestBuildId, session.id))
    .where(eq(todo.id, todoId))
    .get();
}

function todoState(
  db: Db,
  todoId: string,
  runner: MachineRow,
  _since: number,
  waiting: Map<string, PendingRow> | undefined,
): { state: TodoNoticeState; oarStatus: RunnerOfflineContent['todos'][number]['oarStatus'] } {
  const linked = linkedSession(db, todoId);
  const oarStatus = (linked?.status ?? null) as RunnerOfflineContent['todos'][number]['oarStatus'];
  if (waiting?.has(todoId) === true) return { state: 'waiting', oarStatus };
  if (linked === undefined) return { state: 'gone', oarStatus: null };
  if (linked.machineId === runner.id && linked.status === 'parked_offline')
    return { state: 'waiting', oarStatus };
  if (linked.machineId === runner.id && OAR_WAITING_STATUSES.includes(linked.status as never))
    return { state: 'started', oarStatus };
  return { state: linked.machineId === runner.id ? 'gone' : 'moved', oarStatus };
}

function nextContent(
  db: Db,
  current: RunnerOfflineContent,
  runner: MachineRow,
  waiting: Map<string, PendingRow> | undefined,
  now: number,
): RunnerOfflineContent {
  if (current.recoveredAt !== null) return current;
  const back = runner.online || (runner.lastSeenAt ?? 0) !== current.lastSeenAt;
  const listed = new Map(current.todos.map((row) => [row.id, row]));
  if (!back) {
    for (const row of waiting?.values() ?? []) {
      if (!listed.has(row.todoRow.id)) {
        listed.set(row.todoRow.id, {
          id: row.todoRow.id,
          seqNum: row.todoRow.seqNum,
          title: row.todoRow.title,
          state: 'waiting',
        });
      }
    }
  }
  const todos = [...listed.values()]
    .map((row) => ({ ...row, ...todoState(db, row.id, runner, current.lastSeenAt, waiting) }))
    .sort((a, b) => a.seqNum - b.seqNum);
  const backAt = back ? (current.backAt ?? now) : null;
  const settled =
    backAt !== null &&
    (todos.every((row) => row.state !== 'waiting') || now - backAt >= RUNNER_OFFLINE_NOTICE_MS);
  return {
    ...current,
    machineName: machineRowDisplayName(runner),
    todos,
    backAt,
    recoveredAt: settled ? now : null,
  };
}

function publishNotice(deps: ChiefDeps, id: string): void {
  const row = deps.db.select().from(chiefMessage).where(eq(chiefMessage.id, id)).get();
  if (row !== undefined) deps.convHub?.publishMessage(row.threadId, row);
}

export function sweepOfflineRunners(deps: ChiefDeps, now: number = nowMs()): void {
  const { db } = deps;
  reconcileOarOfflineSessions(deps, now);
  const waiting = waitingByMachine(db);
  const machines = new Map<string, MachineRow>(
    db
      .select()
      .from(machine)
      .all()
      .map((row) => [row.id, row]),
  );
  const byMachine = new Map<string, NoticeRow[]>();
  for (const row of db
    .select()
    .from(chiefMessage)
    .where(like(chiefMessage.id, `${NOTICE_PREFIX}%`))
    .all()) {
    let stored: unknown = null;
    try {
      stored = JSON.parse(String(row.content));
    } catch {}
    const parsed = runnerOfflineContentSchema.safeParse(stored);
    if (!parsed.success) continue;
    const group = byMachine.get(parsed.data.machineId) ?? [];
    group.push({ row, content: parsed.data });
    byMachine.set(parsed.data.machineId, group);
  }
  const canonical = new Map<string, NoticeRow>();
  for (const [machineId, group] of byMachine) {
    const keep = canonicalNotice(group, machineId);
    canonical.set(machineId, keep);
    const extras = group.filter((entry) => entry !== keep).map((entry) => entry.row.id);
    if (extras.length > 0) db.delete(chiefMessage).where(inArray(chiefMessage.id, extras)).run();
  }
  const created = new Set<string>();
  for (const [machineId, rows] of waiting) {
    const runner = machines.get(machineId);
    if (runner === undefined || runner.online) continue;
    const lastSeenAt = runner.lastSeenAt ?? 0;
    if (now - lastSeenAt < RUNNER_OFFLINE_NOTICE_MS) continue;
    const existing = canonical.get(machineId);
    if (
      existing !== undefined &&
      existing.content.recoveredAt === null &&
      existing.content.backAt === null
    )
      continue;
    const content = nextContent(
      db,
      {
        kind: RUNNER_OFFLINE_KIND,
        machineId,
        machineName: machineRowDisplayName(runner),
        lastSeenAt,
        todos: [],
        backAt: null,
        recoveredAt: null,
      },
      runner,
      rows,
      now,
    );
    if (existing !== undefined) {
      db.update(chiefMessage)
        .set({ content: JSON.stringify(content), createdAt: now })
        .where(eq(chiefMessage.id, existing.row.id))
        .run();
      publishNotice(deps, existing.row.id);
      continue;
    }
    const thread = coordinatorThreadRow(deps, ensureChief(deps, runner.teamId));
    const id = noticeId(machineId);
    const inserted = db
      .insert(chiefMessage)
      .values({
        id,
        threadId: thread.id,
        role: 'system',
        content: JSON.stringify(content),
        createdAt: now,
      })
      .onConflictDoNothing()
      .run();
    if (inserted.changes > 0) created.add(id);
  }
  const open = db
    .select()
    .from(chiefMessage)
    .where(
      and(
        like(chiefMessage.id, `${NOTICE_PREFIX}%`),
        like(chiefMessage.content, '%recoveredAt\\":null%'),
      ),
    )
    .all();
  for (const row of open) {
    let stored: unknown = null;
    try {
      stored = JSON.parse(String(row.content));
    } catch {}
    const parsed = runnerOfflineContentSchema.safeParse(stored);
    if (!parsed.success || parsed.data.recoveredAt !== null) continue;
    const runner = machines.get(parsed.data.machineId);
    const next =
      runner === undefined
        ? { ...parsed.data, recoveredAt: now }
        : nextContent(db, parsed.data, runner, waiting.get(runner.id), now);
    const text = JSON.stringify(next);
    if (text !== row.content) {
      db.update(chiefMessage).set({ content: text }).where(eq(chiefMessage.id, row.id)).run();
    }
    if (text !== row.content || created.has(row.id)) publishNotice(deps, row.id);
  }
}
