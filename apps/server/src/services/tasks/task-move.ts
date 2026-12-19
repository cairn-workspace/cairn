import { and, eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { machine, todo } from '../../db/schema.js';
import { conflict, notFound } from '../../lib/errors.js';
import { t } from '../../lib/ui.js';
import { projectOfTodo } from '../projects/git.js';
import type { BuildDeps } from './builds.js';

type MachineRow = typeof machine.$inferSelect;

function targetMachine(db: Db, teamId: string, machineId: string): MachineRow {
  const target = db
    .select()
    .from(machine)
    .where(and(eq(machine.id, machineId), eq(machine.teamId, teamId)))
    .get();
  if (target === undefined || target.retiredAt !== null) throw notFound(`machine ${machineId}`);
  return target;
}

export async function moveTaskToMachine(
  deps: BuildDeps,
  todoRow: typeof todo.$inferSelect,
  machineId: string,
): Promise<{ state: 'pinned' | 'moving'; machineId: string; name: string }> {
  if (todoRow.archivedAt !== null) throw conflict(t('http.runner.task_archived'));
  if (todoRow.phase === 'done' || todoRow.phase === 'closed') {
    throw conflict(t('http.runner.task_finished'));
  }
  const target = targetMachine(deps.db, todoRow.teamId, machineId);
  if (!target.online) throw conflict(t('http.runner.target_offline', { machine: target.name }));
  if (projectOfTodo(deps.db, todoRow)?.repoKind === 'local') {
    throw conflict(t('http.runner.local_project_pinned'));
  }

  deps.db
    .update(todo)
    .set({
      routeOverride: { ...(todoRow.routeOverride ?? {}), machineId: target.id },
      v: todoRow.v + 1,
    })
    .where(eq(todo.id, todoRow.id))
    .run();

  // The step table is retired, so there is no active turn left to stop or continue. Moving a
  // task now only pins its next build to the target machine.
  deps.machineHub?.wake(todoRow.teamId);
  return { state: 'pinned', machineId: target.id, name: target.name };
}
