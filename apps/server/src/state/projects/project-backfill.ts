import { and, desc, eq, isNotNull, isNull } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { computerCall, machine, project, session } from '../../db/schema.js';
import type { OarStreamStore } from '../../services/oar/oar-stream-store.js';

export function backfillLocalProjectMachineIds(
  db: Db,
  store:
    | Pick<OarStreamStore, 'readSessionMetadata'>
    | (() => Pick<OarStreamStore, 'readSessionMetadata'>),
): number {
  const pending = db
    .select({
      id: project.id,
      teamId: project.teamId,
      localPath: project.localPath,
    })
    .from(project)
    .where(
      and(
        eq(project.repoKind, 'local'),
        isNotNull(project.localPath),
        isNull(project.localMachineId),
      ),
    )
    .all();
  if (pending.length === 0) return 0;

  const resolvedStore = typeof store === 'function' ? store() : store;

  const activeMachinesByTeam = new Map<string, Set<string>>();
  for (const m of db
    .select({ id: machine.id, teamId: machine.teamId })
    .from(machine)
    .where(isNull(machine.retiredAt))
    .all()) {
    let set = activeMachinesByTeam.get(m.teamId);
    if (set === undefined) {
      set = new Set();
      activeMachinesByTeam.set(m.teamId, set);
    }
    set.add(m.id);
  }

  const teamIds = [...new Set(pending.map((p) => p.teamId))];
  const machineByTeamPath = new Map<string, string>();

  for (const teamId of teamIds) {
    const activeMachines = activeMachinesByTeam.get(teamId);
    if (!activeMachines || activeMachines.size === 0) continue;

    const workerSessions = db
      .select({ id: session.id, machineId: session.machineId })
      .from(session)
      .where(
        and(eq(session.teamId, teamId), eq(session.kind, 'worker'), isNotNull(session.machineId)),
      )
      .orderBy(desc(session.updatedAt))
      .all();

    for (const ws of workerSessions) {
      if (ws.machineId === null || !activeMachines.has(ws.machineId)) continue;
      const meta = resolvedStore.readSessionMetadata(ws.id);
      if (meta?.workspace?.repoKind !== 'local') continue;
      const key = `${teamId}\0${meta.workspace.localPath}`;
      if (!machineByTeamPath.has(key)) {
        machineByTeamPath.set(key, ws.machineId);
      }
    }

    const calls = db
      .select({ machineId: computerCall.machineId, workspace: computerCall.workspace })
      .from(computerCall)
      .where(and(eq(computerCall.teamId, teamId), isNotNull(computerCall.workspace)))
      .orderBy(desc(computerCall.createdAt))
      .all();

    for (const call of calls) {
      if (call.workspace === null || !activeMachines.has(call.machineId)) continue;
      const key = `${teamId}\0${call.workspace}`;
      if (!machineByTeamPath.has(key)) {
        machineByTeamPath.set(key, call.machineId);
      }
    }
  }

  let updated = 0;
  for (const row of pending) {
    if (row.localPath === null) continue;
    const inferred = machineByTeamPath.get(`${row.teamId}\0${row.localPath}`);
    if (inferred === undefined) continue;
    const res = db
      .update(project)
      .set({ localMachineId: inferred })
      .where(and(eq(project.id, row.id), isNull(project.localMachineId)))
      .run();
    if (res.changes === 1) updated += 1;
  }
  return updated;
}

export function backfillWorkerSessionProjectIds(
  db: Db,
  store:
    | Pick<OarStreamStore, 'readSessionMetadata'>
    | (() => Pick<OarStreamStore, 'readSessionMetadata'>),
): number {
  const pending = db
    .select({ id: session.id, teamId: session.teamId })
    .from(session)
    .where(and(eq(session.kind, 'worker'), isNull(session.projectId)))
    .all();
  if (pending.length === 0) return 0;

  const resolvedStore = typeof store === 'function' ? store() : store;
  const projects = new Set(
    db
      .select({ id: project.id, teamId: project.teamId })
      .from(project)
      .all()
      .map((row) => `${row.teamId}\0${row.id}`),
  );
  let updated = 0;
  for (const row of pending) {
    const metadata = resolvedStore.readSessionMetadata(row.id);
    const projectId = metadata?.projectId?.trim();
    if (!projectId || !projects.has(`${row.teamId}\0${projectId}`)) continue;
    const result = db
      .update(session)
      .set({ projectId })
      .where(and(eq(session.id, row.id), isNull(session.projectId)))
      .run();
    updated += result.changes;
  }
  return updated;
}

export function researchProjectId(teamId: string): string {
  return `research-${teamId}`;
}
