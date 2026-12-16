import { and, eq, inArray } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { machine, project, session, todo, todoSwarmState } from '../db/schema.js';
import { notFound } from '../lib/errors.js';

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

const TERMINAL_OAR_SESSION_STATUSES = new Set<string>([
  'completed',
  'failed',
  'aborted',
  'disposed',
]);

export interface ReclaimableWorkspacesInput {
  machineId: string;
  teamId: string;
  conversationIds?: readonly string[];
  /**
   * False means this session is a repo workspace whose latest epoch has no git
   * receipt proving the work was delivered (or that there was nothing to deliver). Sessions without repo
   * workspace metadata should return true.
   */
  hasRequiredGitReceipt?: ((sessionId: string, runEpoch: number) => boolean) | undefined;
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
    })
    .from(session)
    .where(and(eq(session.teamId, input.teamId), inArray(session.kind, ['worker', 'verifier'])))
    .all();

  const teamTodos = db
    .select({
      id: todo.id,
      projectId: todo.projectId,
      latestBuildId: todo.latestBuildId,
      archivedAt: todo.archivedAt,
    })
    .from(todo)
    .where(eq(todo.teamId, input.teamId))
    .all();

  const todoById = new Map<string, (typeof teamTodos)[number]>(teamTodos.map((t) => [t.id, t]));
  const todoByBuildId = new Map<string, (typeof teamTodos)[number]>();
  for (const t of teamTodos) {
    if (t.latestBuildId !== null) todoByBuildId.set(t.latestBuildId, t);
  }
  const swarmRows = db
    .select({
      todoId: todoSwarmState.todoId,
      stage: todoSwarmState.stage,
      authorSessionId: todoSwarmState.authorSessionId,
      verifierSessionId: todoSwarmState.verifierSessionId,
    })
    .from(todoSwarmState)
    .where(eq(todoSwarmState.teamId, input.teamId))
    .all();
  for (const sr of swarmRows) {
    const t = todoById.get(sr.todoId);
    if (t === undefined) continue;
    if (sr.authorSessionId !== null) todoByBuildId.set(sr.authorSessionId, t);
    if (sr.verifierSessionId !== null) todoByBuildId.set(sr.verifierSessionId, t);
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
  for (const sr of swarmRows) {
    if (sr.stage === 'verifying' || sr.stage === 'bounced') {
      activeTodoIds.add(sr.todoId);
    }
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
          })
          .from(session)
          .where(
            and(
              eq(session.teamId, input.teamId),
              inArray(session.kind, ['worker', 'verifier']),
              inArray(session.id, [...filterSet]),
            ),
          )
          .all();

  const reclaimable: string[] = [];
  for (const worker of candidates) {
    if (worker.teamId !== input.teamId) continue;
    if (worker.machineId !== null && worker.machineId !== input.machineId) continue;
    if (ACTIVE_OAR_SESSION_STATUSES.has(worker.status)) continue;
    if (
      input.hasRequiredGitReceipt !== undefined &&
      !input.hasRequiredGitReceipt(worker.id, worker.runEpoch)
    ) {
      continue;
    }

    const linkedTodo = todoByBuildId.get(worker.id);
    if (linkedTodo !== undefined && activeTodoIds.has(linkedTodo.id)) continue;

    const isArchivedTodoOrProject =
      linkedTodo !== undefined &&
      (linkedTodo.archivedAt !== null || archivedProjects.has(linkedTodo.projectId));
    const isLinkedAsLatestToUnarchivedTodo =
      linkedTodo !== undefined &&
      linkedTodo.archivedAt === null &&
      !archivedProjects.has(linkedTodo.projectId);

    // Keep the workspace for a terminal session that is still the latest build of an
    // unarchived todo so a drawer follow-up can resume in the exact same workspace.
    if (isLinkedAsLatestToUnarchivedTodo) continue;

    const isSupersededOrUnlinked = linkedTodo === undefined;
    if (
      isArchivedTodoOrProject ||
      (isSupersededOrUnlinked && TERMINAL_OAR_SESSION_STATUSES.has(worker.status))
    ) {
      reclaimable.push(worker.id);
    }
  }
  return reclaimable;
}
