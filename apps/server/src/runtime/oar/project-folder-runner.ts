import { DISPATCH_REJECT_CODES } from '@cairn/shared';
import { and, desc, eq, isNotNull } from 'drizzle-orm';
import { machine, session } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { machineRowDisplayName } from '../../machines/machine-display.js';
import type { OarWorkerDispatchDeps } from './oar-worker-dispatch-deps.js';
import {
  tryWorkerDispatchRunner,
  type WorkerRunnerSelectionOptions,
  type WorkerRunnerSelectionResult,
} from './worker-dispatch-runner-selection.js';

export function projectFolderRunner(
  deps: Pick<OarWorkerDispatchDeps, 'db' | 'machineHub' | 'teamId'>,
  projectId: string,
  options: WorkerRunnerSelectionOptions,
): WorkerRunnerSelectionResult | null {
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
  if (last === undefined || last.retiredAt !== null) return null;
  if (last.online && deps.machineHub.isConnected(last.id)) {
    return tryWorkerDispatchRunner(deps, last.id, options);
  }
  const name = machineRowDisplayName(last);
  throw new HttpError(
    409,
    `The files of this project are on "${name}", which is offline (reason: project-on-other-machine). Ask the owner via ask_user whether to wait for "${name}" or to start over in an empty folder on another computer; only for the second answer, dispatch again with that computer as machineId.`,
    DISPATCH_REJECT_CODES.projectOnOtherMachine,
    { machineId: last.id },
  );
}
