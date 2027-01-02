import { existsSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { type CreateProjectBody, isTaskAppLive, type ProjectRepository } from '@cairn/shared';
import { eq, inArray, or, sql } from 'drizzle-orm';
import { cancelQuotaWaitControl } from '../../accounts/providers/quota-classifier.js';
import { sqliteClientOf } from '../../db/client.js';
import {
  agentMemory,
  build,
  chief,
  chiefThread,
  memoryCorrection,
  memoryEdit,
  memoryFtsMeta,
  message,
  project,
  schedule,
  secret,
  session,
  todo,
  todoRun,
} from '../../db/schema.js';
import type { GithubConnectionPin, GithubTokenDeps } from '../../integrations/github-connection.js';
import { retireEntityNotifications } from '../../integrations/notifications/notifications.js';
import { retireTodoPushState } from '../../integrations/notifications/push.js';
import { HttpError } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import type { CairnSourceRoots } from '../../lib/local-source.js';
import { retireTodoDeliverables } from '../../machines/machine-deliverables.js';
import { clearCjkDualFts } from '../../memory/cjk-fts5.js';
import { dropHeldUpdatesForTodos } from '../../runtime/coordinator/holding-updates.js';
import { removeChiefWatchesForProject } from '../../runtime/coordinator/watch-store.js';
import { cancelPendingOarSessionFollowups } from '../../runtime/oar/oar-worker-dispatch.js';
import { closeSessionCardsForCleanup } from '../../runtime/tasks/todo-archive-cleanup.js';
import { deleteTodosByIds } from '../../runtime/tasks/todo-writers.js';
import { isGithubRepoRef, type RepoCtx } from './git.js';
import { dispatchHostedCleanup, enqueueHostedCleanup } from './hosted-cleanup.js';
import {
  backfillLocalProjectMachineIds,
  backfillWorkerSessionProjectIds,
  researchProjectId,
} from './project-backfill.js';
import { updateProject } from './project-update.js';
import {
  assertGithubRepoReachable,
  assertLocalMachineExists,
  assertProjectGithubBindingCurrent,
  normalizeLocalMachineId,
  type ProjectDeps,
  type ProjectRow,
  type ProjectTx,
  projectRunningWork,
  validateLocalProjectTarget,
} from './project-validation.js';

export {
  backfillLocalProjectMachineIds,
  backfillWorkerSessionProjectIds,
  type ProjectTx,
  researchProjectId,
  updateProject,
};

export async function createProject(
  ctx: RepoCtx & GithubTokenDeps & CairnSourceRoots,
  input: CreateProjectBody & { teamId: string },
  pairedDeviceId: string | null = null,
): Promise<ProjectRow> {
  const kind = input.kind ?? input.repoKind;
  if (kind === 'hosted') {
    throw new HttpError(
      400,
      'invalid body at repoKind: hosted projects are read-only; new hosted projects cannot be created',
    );
  }
  let githubRepo: string | null = null;
  let bindingPin: GithubConnectionPin | null = null;
  if (kind === 'github') {
    const ref =
      typeof input.githubRepo === 'string'
        ? input.githubRepo
        : input.githubRepo
          ? `${input.githubRepo.owner}/${input.githubRepo.repo}`
          : undefined;
    if (ref === undefined || !isGithubRepoRef(ref)) {
      throw new HttpError(400, 'invalid body at githubRepo: expected "owner/repo"');
    }
    if (input.localPath != null && input.localPath.trim() !== '') {
      throw new HttpError(400, 'invalid body at localPath: not allowed for kind "github"');
    }
    const binding = await assertGithubRepoReachable(ctx, input.teamId, ref);
    bindingPin = binding.pin;
    githubRepo = ref;
  } else if (kind === 'local' && input.githubRepo !== undefined) {
    throw new HttpError(400, 'invalid body at githubRepo: not allowed for kind "local"');
  }
  const rawLocalMachineId = normalizeLocalMachineId(input.localMachineId);
  const preferredMachineId = normalizeLocalMachineId(input.preferredMachineId);
  if (preferredMachineId !== null) {
    assertLocalMachineExists(ctx.db, input.teamId, preferredMachineId, 'preferredMachineId');
  }
  if (kind !== 'local' && rawLocalMachineId !== null) {
    throw new HttpError(
      400,
      `invalid body at localMachineId: not allowed for kind "${kind ?? 'none'}"`,
    );
  }
  let localPath: string | null = null;
  let localMachineId: string | null = rawLocalMachineId;
  if (kind === 'local') {
    const target = await validateLocalProjectTarget(
      ctx.db,
      input.teamId,
      rawLocalMachineId,
      input.localPath,
      {
        skillsDir: ctx.skillsDir,
        homeDir: ctx.homeDir,
        dataDir: ctx.dataDir,
        workspacesDir: ctx.workspacesDir,
        reposDir: ctx.reposDir,
        attachmentsDir: ctx.attachmentsDir,
        logger: ctx.logger,
      },
    );
    localPath = target.localPath;
    localMachineId = target.localMachineId;
  }
  const id = newRecordId();
  return ctx.db.transaction(
    (tx) => {
      assertProjectGithubBindingCurrent(tx, input.teamId, bindingPin, pairedDeviceId);
      const repositories: ProjectRepository[] | null =
        kind === 'github' && githubRepo !== null
          ? [{ repoKind: 'github', githubRepo, baseBranch: null }]
          : kind === 'local' && localPath !== null
            ? [{ repoKind: 'local', localPath, localMachineId, baseBranch: null }]
            : null;
      const row = tx
        .insert(project)
        .values({
          id,
          name: input.name,
          teamId: input.teamId,
          repoKind: kind ?? null,
          githubRepo,
          localPath,
          localMachineId,
          preferredMachineId,
          repositories,
          ...(input.landingMode !== undefined
            ? { autonomy: { landingMode: input.landingMode } }
            : {}),
        })
        .returning()
        .get();
      if (row === undefined) throw new HttpError(500, `project ${id} was not saved`);
      return row;
    },
    { behavior: 'immediate' },
  );
}

export interface LiveProjectTaskApp {
  readonly todoId: string;
  readonly machineId: string;
}

export function deleteProjectInTx(
  deps: ProjectDeps,
  tx: ProjectTx,
  id: string,
  beforeCommit?: (tx: ProjectTx, row: ProjectRow) => void,
  onLiveTaskApps?: (apps: readonly LiveProjectTaskApp[]) => void,
): ProjectRow | null {
  const row = tx.select().from(project).where(eq(project.id, id)).get();
  if (!row) return null;
  const running = projectRunningWork(tx, id);
  if (running.length > 0) {
    throw new HttpError(
      409,
      `cannot delete project while work is running: ${running.join('; ')}`,
      'project-running',
    );
  }
  const todoRows = tx
    .select({ id: todo.id, app: todo.app, latestBuildId: todo.latestBuildId })
    .from(todo)
    .where(eq(todo.projectId, id))
    .all();
  const todoIds = todoRows.map((r) => r.id);
  const runSessionIds =
    todoIds.length > 0
      ? tx
          .select({ runId: todoRun.runId })
          .from(todoRun)
          .where(inArray(todoRun.todoId, todoIds))
          .all()
          .map((r) => r.runId)
      : [];
  const projectSessionIds = tx
    .select({ id: session.id })
    .from(session)
    .where(eq(session.projectId, id))
    .all()
    .map((r) => r.id);
  const followupSessionIds = [
    ...new Set([
      ...projectSessionIds,
      ...todoRows.map((r) => r.latestBuildId).filter((sid): sid is string => sid !== null),
      ...runSessionIds,
    ]),
  ];
  if (followupSessionIds.length > 0) {
    const cancelAt = nowMs();
    for (const sessionId of followupSessionIds) {
      cancelQuotaWaitControl(tx, sessionId, cancelAt);
    }
    cancelPendingOarSessionFollowups(deps.db, followupSessionIds);
    closeSessionCardsForCleanup(
      { db: deps.db, ...(deps.convHub !== undefined ? { convHub: deps.convHub } : {}) },
      followupSessionIds,
    );
  }
  const liveApps: LiveProjectTaskApp[] = [];
  for (const r of todoRows) {
    if (r.app !== null && isTaskAppLive(r.app.status)) {
      liveApps.push({ todoId: r.id, machineId: r.app.machineId });
    }
  }
  if (liveApps.length > 0) onLiveTaskApps?.(liveApps);
  const buildIds =
    todoIds.length > 0
      ? tx
          .select({ id: build.id })
          .from(build)
          .where(inArray(build.todoId, todoIds))
          .all()
          .map((r) => r.id)
      : [];
  if (buildIds.length > 0) {
    tx.delete(message).where(inArray(message.conversationId, buildIds)).run();
  }
  tx.delete(memoryCorrection)
    .where(or(eq(memoryCorrection.projectId, id), inArray(memoryCorrection.buildId, buildIds)))
    .run();
  tx.delete(memoryEdit).where(eq(memoryEdit.projectId, id)).run();
  const ftsDocKeys = tx
    .select({ docKey: memoryFtsMeta.docKey })
    .from(memoryFtsMeta)
    .where(eq(memoryFtsMeta.projectId, id))
    .all()
    .map((r) => r.docKey);
  tx.delete(memoryFtsMeta).where(eq(memoryFtsMeta.projectId, id)).run();
  if (ftsDocKeys.length > 0) {
    const docmapTable = tx.get<{ name: string }>(
      sql`select name from sqlite_master where type = 'table' and name = 'memory_fts_docmap'`,
    );
    if (docmapTable !== undefined) {
      clearCjkDualFts(sqliteClientOf(deps.db), ftsDocKeys);
    }
  }
  retireTodoDeliverables(deps.db, todoIds);
  const threadIds = tx
    .select({ id: chiefThread.id })
    .from(chiefThread)
    .where(eq(chiefThread.projectId, id))
    .all()
    .map((r) => r.id);
  retireTodoPushState(tx, row.teamId, todoIds);
  retireEntityNotifications(tx, row.teamId, [...todoIds, ...threadIds]);
  tx.delete(schedule).where(eq(schedule.projectId, id)).run();
  tx.delete(secret).where(eq(secret.projectId, id)).run();
  removeChiefWatchesForProject(tx, row.teamId, id);
  deleteTodosByIds(tx, todoIds);
  for (const chiefRow of tx.select().from(chief).where(eq(chief.teamId, row.teamId)).all()) {
    const next = chiefRow.watches.filter((w) => !todoIds.includes(w.todoId));
    if (next.length !== chiefRow.watches.length) {
      tx.update(chief).set({ watches: next }).where(eq(chief.id, chiefRow.id)).run();
    }
  }
  tx.delete(agentMemory).where(eq(agentMemory.projectId, id)).run();
  const ftsTable = tx.get<{ name: string }>(
    sql`select name from sqlite_master where type = 'table' and name = 'memory_fts'`,
  );
  if (ftsTable !== undefined) {
    const ftsCols = tx
      .all<{ name: string }>(sql`pragma table_info('memory_fts')`)
      .map((c) => c.name);
    if (ftsCols.includes('projectId')) {
      tx.run(sql`delete from memory_fts where projectId = ${id}`);
    } else if (ftsCols.includes('project_id')) {
      tx.run(sql`delete from memory_fts where project_id = ${id}`);
    }
  }
  tx.update(chiefThread)
    .set({ projectId: null, archivedAt: sql`coalesce(${chiefThread.archivedAt}, ${nowMs()})` })
    .where(eq(chiefThread.projectId, id))
    .run();
  tx.delete(project).where(eq(project.id, id)).run();
  beforeCommit?.(tx, row);
  if (row.repoKind === 'hosted' && row.repoName !== null) {
    enqueueHostedCleanup(tx, row, `cleanup-${row.id}`);
  }
  if (todoIds.length > 0) dropHeldUpdatesForTodos(deps.db, todoIds);
  return row;
}

export function finalizeProjectDelete(
  deps: ProjectDeps,
  removed: Pick<ProjectRow, 'id' | 'teamId'>,
  liveTaskApps: readonly LiveProjectTaskApp[] = [],
): void {
  for (const app of liveTaskApps) {
    deps.machineHub?.sendToMachine?.(app.machineId, {
      type: 'machine.app.stop',
      todoId: app.todoId,
    });
  }
  cleanupProjectMemoryDir(deps.dataDir ?? dirname(deps.reposDir), removed.teamId, removed.id);
  dispatchHostedCleanup(deps.db, deps.reposDir);
}

export function deleteProject(
  deps: ProjectDeps,
  id: string,
  beforeCommit?: (tx: ProjectTx, row: ProjectRow) => void,
): boolean {
  let liveTaskApps: readonly LiveProjectTaskApp[] = [];
  const removed = deps.db.transaction(
    (tx) =>
      deleteProjectInTx(deps, tx, id, beforeCommit, (apps) => {
        liveTaskApps = apps;
      }),
    {
      behavior: 'immediate',
    },
  );
  if (removed === null) return false;
  finalizeProjectDelete(deps, removed, liveTaskApps);
  return true;
}

export function cleanupProjectMemoryDir(dataDir: string, teamId: string, projectId: string): void {
  const base = resolve(dataDir, 'memory', 'teams');
  const target = resolve(base, teamId, 'projects', projectId);
  if (!target.startsWith(`${base}/`) && !target.startsWith(`${base}\\`)) return;
  if (!existsSync(target)) return;
  rmSync(target, { recursive: true, force: true });
}
