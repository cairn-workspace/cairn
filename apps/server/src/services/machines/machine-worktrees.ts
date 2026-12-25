import {
  DEFAULT_GIT_AUTO_ARCHIVE_MERGED,
  DEFAULT_GIT_AUTO_FIX_NEW_PRS,
  DEFAULT_GIT_BRANCH_PREFIX,
  type GitSettings,
  type MachineWorktree,
  type MachineWorktreeItem,
  type MachineWorktreesRemoveResult,
  type PatchGitSettingsBody,
  TURN_RUNNING_OAR_SESSION_STATUSES,
} from '@cairn/shared';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { machine, session, team, todo, todoRun } from '../../db/schema.js';
import { HttpError, notFound } from '../../lib/errors.js';
import { type RunnerReplyHub, requestRunnerReply } from './runner-replies.js';

export const WORKTREE_REMOVE_TIMEOUT_MS = 30_000;

export function readTeamGitSettings(db: Db, teamId: string): GitSettings {
  const row = db
    .select({
      branchPrefix: team.gitBranchPrefix,
      autoFixNewPrs: team.gitAutoFixNewPrs,
      autoArchiveMerged: team.gitAutoArchiveMerged,
    })
    .from(team)
    .where(eq(team.id, teamId))
    .get();
  if (!row) throw notFound(`team ${teamId}`);
  return {
    branchPrefix: row.branchPrefix || DEFAULT_GIT_BRANCH_PREFIX,
    autoFixNewPrs: row.autoFixNewPrs ?? DEFAULT_GIT_AUTO_FIX_NEW_PRS,
    autoArchiveMerged: row.autoArchiveMerged ?? DEFAULT_GIT_AUTO_ARCHIVE_MERGED,
  };
}

export function updateTeamGitSettings(
  db: Db,
  teamId: string,
  patch: PatchGitSettingsBody,
): GitSettings {
  const current = readTeamGitSettings(db, teamId);
  const next: GitSettings = {
    branchPrefix: patch.branchPrefix ?? current.branchPrefix,
    autoFixNewPrs: patch.autoFixNewPrs ?? current.autoFixNewPrs,
    autoArchiveMerged: patch.autoArchiveMerged ?? current.autoArchiveMerged,
  };
  db.update(team)
    .set({
      gitBranchPrefix: next.branchPrefix,
      gitAutoFixNewPrs: next.autoFixNewPrs,
      gitAutoArchiveMerged: next.autoArchiveMerged,
    })
    .where(eq(team.id, teamId))
    .run();
  return next;
}

export function storeMachineWorktrees(
  db: Db,
  machineId: string,
  items: readonly MachineWorktreeItem[],
): void {
  db.update(machine)
    .set({ worktrees: [...items] })
    .where(eq(machine.id, machineId))
    .run();
}

export function removeStoredMachineWorktree(db: Db, machineId: string, worktreeId: string): void {
  const row = db
    .select({ worktrees: machine.worktrees })
    .from(machine)
    .where(eq(machine.id, machineId))
    .get();
  if (!row?.worktrees) return;
  const next = row.worktrees.filter((item) => item.id !== worktreeId);
  if (next.length === row.worktrees.length) return;
  db.update(machine).set({ worktrees: next }).where(eq(machine.id, machineId)).run();
}

export function listTeamWorktrees(db: Db, teamId: string): MachineWorktree[] {
  const machines = db
    .select({
      id: machine.id,
      worktrees: machine.worktrees,
    })
    .from(machine)
    .where(and(eq(machine.teamId, teamId), isNull(machine.retiredAt)))
    .all();

  const allItems: Array<{ machineId: string; item: MachineWorktreeItem }> = [];
  for (const m of machines) {
    for (const item of m.worktrees ?? []) {
      allItems.push({ machineId: m.id, item });
    }
  }
  if (allItems.length === 0) return [];

  const ids = [...new Set(allItems.map((entry) => entry.item.id))];
  const todoByBuild = new Map<string, string>();
  for (const row of db
    .select({ todoId: todo.id, buildId: todo.latestBuildId })
    .from(todo)
    .where(and(eq(todo.teamId, teamId), inArray(todo.latestBuildId, ids)))
    .all()) {
    if (row.buildId !== null) todoByBuild.set(row.buildId, row.todoId);
  }
  const missingIds = ids.filter((id) => !todoByBuild.has(id));
  if (missingIds.length > 0) {
    for (const row of db
      .select({ todoId: todoRun.todoId, runId: todoRun.runId })
      .from(todoRun)
      .where(inArray(todoRun.runId, missingIds))
      .all()) {
      if (!todoByBuild.has(row.runId)) todoByBuild.set(row.runId, row.todoId);
    }
  }

  const runningIds = new Set(
    db
      .select({ id: session.id })
      .from(session)
      .where(
        and(
          eq(session.teamId, teamId),
          inArray(session.id, ids),
          inArray(session.status, [...TURN_RUNNING_OAR_SESSION_STATUSES, 'stopping']),
        ),
      )
      .all()
      .map((row) => row.id),
  );

  return allItems.map(({ machineId, item }) => ({
    ...item,
    machineId,
    todoId: todoByBuild.get(item.id) ?? null,
    running: Boolean(item.running) || runningIds.has(item.id),
    onlyHere: Boolean(item.onlyHere),
  }));
}

export async function requestRemoveMachineWorktree(
  deps: { db: Db; machineHub: RunnerReplyHub },
  teamId: string,
  machineId: string,
  worktreeId: string,
  timeoutMs = WORKTREE_REMOVE_TIMEOUT_MS,
): Promise<{ ok: true }> {
  const row = deps.db
    .select({ id: machine.id, teamId: machine.teamId, retiredAt: machine.retiredAt })
    .from(machine)
    .where(and(eq(machine.id, machineId), eq(machine.teamId, teamId), isNull(machine.retiredAt)))
    .get();
  if (!row) throw notFound(`machine ${machineId}`);

  const outcome = await requestRunnerReply<MachineWorktreesRemoveResult, { status: 'timeout' }>(
    deps.machineHub,
    row.id,
    'worktrees-remove',
    { type: 'machine.worktrees.remove', worktreeId },
    { ms: timeoutMs, outcome: { status: 'timeout' } },
  );

  if (outcome.status === 'removed') {
    removeStoredMachineWorktree(deps.db, row.id, worktreeId);
    return { ok: true };
  }
  if (outcome.status === 'running') {
    throw new HttpError(409, outcome.error ?? 'Worktree is in use by a running task');
  }
  if (outcome.status === 'dirty') {
    throw new HttpError(409, outcome.error ?? 'Worktree has uncommitted or unpushed changes');
  }
  if (outcome.status === 'offline') {
    throw new HttpError(409, 'Machine is offline');
  }
  if (outcome.status === 'not_found') {
    removeStoredMachineWorktree(deps.db, row.id, worktreeId);
    throw notFound(`worktree ${worktreeId}`);
  }
  if (outcome.status === 'timeout') {
    throw new HttpError(504, 'Timed out waiting for machine to remove worktree');
  }
  throw new HttpError(500, outcome.error);
}

export async function archiveCleanWorktreesForBuild(
  deps: { db: Db; machineHub?: RunnerReplyHub },
  teamId: string,
  buildId: string,
  timeoutMs = WORKTREE_REMOVE_TIMEOUT_MS,
): Promise<number> {
  if (!deps.machineHub) return 0;
  const settings = readTeamGitSettings(deps.db, teamId);
  if (!settings.autoArchiveMerged) return 0;
  const candidates = listTeamWorktrees(deps.db, teamId).filter(
    (entry) => entry.id === buildId && !entry.running && !entry.onlyHere,
  );
  let archived = 0;
  for (const entry of candidates) {
    const outcome = await requestRunnerReply<MachineWorktreesRemoveResult, { status: 'timeout' }>(
      deps.machineHub,
      entry.machineId,
      'worktrees-remove',
      { type: 'machine.worktrees.remove', worktreeId: buildId, onlyIfClean: true },
      { ms: timeoutMs, outcome: { status: 'timeout' } },
    );
    if (outcome.status === 'removed' || outcome.status === 'not_found') {
      removeStoredMachineWorktree(deps.db, entry.machineId, buildId);
      if (outcome.status === 'removed') archived += 1;
    }
  }
  return archived;
}
