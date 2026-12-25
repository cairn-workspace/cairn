import { and, desc, eq, isNotNull } from 'drizzle-orm';
import { machine, session } from '../../db/schema.js';
import type { OarWorkerDispatchDeps } from './oar-worker-dispatch-deps.js';
import {
  type FullMachineRow,
  isRunnerEligibleForDispatch,
  type WorkerRunnerSelectionOptions,
} from './worker-dispatch-runner-selection.js';

export function projectFolderRunner(
  deps: Pick<OarWorkerDispatchDeps, 'db' | 'machineHub' | 'teamId'>,
  projectId: string,
  options: WorkerRunnerSelectionOptions,
): FullMachineRow | null {
  const last = deps.db
    .select({ machine })
    .from(session)
    .innerJoin(machine, eq(machine.id, session.machineId))
    .where(
      and(
        eq(session.projectId, projectId),
        eq(session.teamId, deps.teamId),
        eq(session.kind, 'worker'),
        isNotNull(session.machineId),
      ),
    )
    .orderBy(desc(session.createdAt))
    .limit(1)
    .get()?.machine;
  if (last === undefined || last.retiredAt !== null || !last.acceptsAutoDispatch) return null;
  return isRunnerEligibleForDispatch(deps, last, options) ? last : null;
}
