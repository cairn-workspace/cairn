import type { ServerDrainStatus } from '@cairn/shared';
import { and, count, eq, inArray, isNotNull, isNull, ne } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { chiefThread, computerCall, coordinatorInput, session } from '../db/schema.js';
import { outsideArchivedProject } from '../services/projects/project-visibility.js';

const ACTIVE_WORKER_STATUSES = ['opening', 'active', 'stopping'] as const;
const WORKER_KINDS = ['worker', 'helper'] as const;

export function readServerDrainStatus(db: Db): ServerDrainStatus {
  const activeRuns =
    db
      .select({ value: count() })
      .from(chiefThread)
      .where(and(isNull(chiefThread.archivedAt), isNotNull(chiefThread.activeRun)))
      .get()?.value ?? 0;

  const pendingInputs =
    db
      .select({ value: count() })
      .from(coordinatorInput)
      .innerJoin(chiefThread, eq(coordinatorInput.threadId, chiefThread.id))
      .where(
        and(
          eq(coordinatorInput.state, 'pending'),
          isNull(chiefThread.archivedAt),
          outsideArchivedProject(db, chiefThread.projectId),
        ),
      )
      .get()?.value ?? 0;

  const coordinatorTurns = activeRuns + pendingInputs;

  const workerSessions =
    db
      .select({ value: count() })
      .from(session)
      .where(
        and(
          inArray(session.kind, WORKER_KINDS),
          inArray(session.status, ACTIVE_WORKER_STATUSES),
          isNull(session.closedAt),
        ),
      )
      .get()?.value ?? 0;

  const computerCalls =
    db
      .select({ value: count() })
      .from(computerCall)
      .where(
        and(
          inArray(computerCall.state, ['dispatched', 'running']),
          ne(computerCall.tool, 'request_takeover'),
        ),
      )
      .get()?.value ?? 0;

  return {
    coordinatorTurns,
    workerSessions,
    computerCalls,
    total: coordinatorTurns + workerSessions + computerCalls,
  };
}
