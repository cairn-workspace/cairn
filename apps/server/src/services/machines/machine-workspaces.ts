import { and, eq, inArray } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { machine, project, session, todo } from '../../db/schema.js';
import { notFound } from '../../lib/errors.js';

const ACTIVE_OAR_SESSION_STATUSES = new Set<string>([
  'opening',
  'active',
  'stopping',
  'running',
  'warm_idle',
  'waiting_approval',
  'waiting_question',
  'needs_attention',
  'rate_limited',
  'parked_offline',
]);

function isSettledTodoPhase(phase: string): boolean {
  return phase === 'done' || phase === 'stopped' || phase === 'closed';
}

const TERMINAL_OAR_SESSION_STATUSES = new Set<string>(['completed', 'failed', 'disposed']);
export const DEFAULT_ARCHIVED_PROJECT_REPO_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_PUSHED_WORKTREE_WARM_WINDOW_MS = 2 * 60 * 60 * 1000;

export interface ReclaimableWorkspacesInput {
  machineId: string;
  teamId: string;
  conversationIds?: readonly string[];
  hasRequiredGitReceipt?: ((sessionId: string, runEpoch: number) => boolean) | undefined;
  now?: number | undefined;
  pushedWarmWindowMs?: number | undefined;
}

export interface ReclaimableArchivedProjectsInput {
  teamId: string;
  projectIds?: readonly string[];
  now?: number | undefined;
  ttlMs?: number | undefined;
}

/**
 * Return workspace/session IDs on `machineId` whose OAR worker sessions are
 * terminal (`completed`, `failed`, `aborted`, `disposed` without an active sibling
 * on the same todo) or belong to archived todos/projects.
 * Strictly excludes active/opening/waiting/rate_limited sessions and other teams.
 */
export function listReclaimableMachineWorkspaces(
  db: Db,
  input: ReclaimableWorkspacesInput,
): string[] {
  const machineRow = db.select().from(machine).where(eq(machine.id, input.machineId)).get();
  if (!machineRow || machineRow.teamId !== input.teamId) {
    throw notFound(`machine ${input.machineId}`);
  }
  if (input.conversationIds !== undefined && input.conversationIds.length === 0) {
    return [];
  }

  const allTeamWorkers = db
    .select({
      id: session.id,
      teamId: session.teamId,
      machineId: session.machineId,
      status: session.status,
      runEpoch: session.runEpoch,
      updatedAt: session.updatedAt,
    })
    .from(session)
    .where(and(eq(session.teamId, input.teamId), eq(session.kind, 'worker')))
    .all();

  const teamTodos = db
    .select({
      id: todo.id,
      projectId: todo.projectId,
      latestBuildId: todo.latestBuildId,
      archivedAt: todo.archivedAt,
      phase: todo.phase,
    })
    .from(todo)
    .where(eq(todo.teamId, input.teamId))
    .all();

  const todoByBuildId = new Map<string, (typeof teamTodos)[number]>();
  for (const t of teamTodos) {
    if (t.latestBuildId !== null) todoByBuildId.set(t.latestBuildId, t);
  }

  const archivedProjects = new Set<string>(
    db
      .select({ id: project.id, archivedAt: project.archivedAt })
      .from(project)
      .where(eq(project.teamId, input.teamId))
      .all()
      .filter((p) => p.archivedAt !== null)
      .map((p) => p.id),
  );

  const activeTodoIds = new Set<string>();
  for (const worker of allTeamWorkers) {
    if (!ACTIVE_OAR_SESSION_STATUSES.has(worker.status)) continue;
    const linked = todoByBuildId.get(worker.id);
    if (linked !== undefined) activeTodoIds.add(linked.id);
  }

  const filterSet =
    input.conversationIds === undefined ? null : new Set<string>(input.conversationIds);

  const candidates =
    filterSet === null
      ? allTeamWorkers
      : db
          .select({
            id: session.id,
            teamId: session.teamId,
            machineId: session.machineId,
            status: session.status,
            runEpoch: session.runEpoch,
            updatedAt: session.updatedAt,
          })
          .from(session)
          .where(
            and(
              eq(session.teamId, input.teamId),
              eq(session.kind, 'worker'),
              inArray(session.id, [...filterSet]),
            ),
          )
          .all();

  const now = input.now ?? Date.now();
  const pushedWarmWindowMs = input.pushedWarmWindowMs ?? DEFAULT_PUSHED_WORKTREE_WARM_WINDOW_MS;
  const reclaimable: string[] = [];
  for (const worker of candidates) {
    if (worker.teamId !== input.teamId) continue;
    if (worker.machineId !== null && worker.machineId !== input.machineId) continue;
    if (ACTIVE_OAR_SESSION_STATUSES.has(worker.status)) continue;
    const hasGitReceipt =
      input.hasRequiredGitReceipt === undefined
        ? true
        : input.hasRequiredGitReceipt(worker.id, worker.runEpoch);
    if (!hasGitReceipt) {
      continue;
    }

    const linkedTodo = todoByBuildId.get(worker.id);
    if (linkedTodo !== undefined && activeTodoIds.has(linkedTodo.id)) continue;

    if (linkedTodo === undefined) {
      if (TERMINAL_OAR_SESSION_STATUSES.has(worker.status)) reclaimable.push(worker.id);
      continue;
    }
    const isOpenTodo =
      linkedTodo.archivedAt === null &&
      !archivedProjects.has(linkedTodo.projectId) &&
      !isSettledTodoPhase(linkedTodo.phase);
    if (!isOpenTodo) {
      reclaimable.push(worker.id);
      continue;
    }
    if (
      input.hasRequiredGitReceipt !== undefined &&
      worker.status === 'completed' &&
      now - worker.updatedAt >= pushedWarmWindowMs
    ) {
      reclaimable.push(worker.id);
    }
  }
  return reclaimable;
}

export function listReclaimableArchivedProjects(
  db: Db,
  input: ReclaimableArchivedProjectsInput,
): string[] {
  if (input.projectIds !== undefined && input.projectIds.length === 0) {
    return [];
  }
  const now = input.now ?? Date.now();
  const ttlMs = input.ttlMs ?? DEFAULT_ARCHIVED_PROJECT_REPO_TTL_MS;
  const filterSet = input.projectIds === undefined ? null : new Set(input.projectIds);

  const activeProjectIds = new Set<string>();
  const activeSessions = db
    .select({ projectId: session.projectId, status: session.status })
    .from(session)
    .where(and(eq(session.teamId, input.teamId), eq(session.kind, 'worker')))
    .all();
  for (const row of activeSessions) {
    if (row.projectId !== null && ACTIVE_OAR_SESSION_STATUSES.has(row.status)) {
      activeProjectIds.add(row.projectId);
    }
  }

  const projects = db
    .select({ id: project.id, archivedAt: project.archivedAt })
    .from(project)
    .where(eq(project.teamId, input.teamId))
    .all();

  const reclaimable: string[] = [];
  for (const p of projects) {
    if (filterSet !== null && !filterSet.has(p.id)) continue;
    if (p.archivedAt === null) continue;
    if (now - p.archivedAt < ttlMs) continue;
    if (activeProjectIds.has(p.id)) continue;
    reclaimable.push(p.id);
  }
  return reclaimable;
}
