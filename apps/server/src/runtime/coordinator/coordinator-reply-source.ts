import { and, desc, eq } from 'drizzle-orm';
import { type MessageFileSource, session, todo } from '../../db/schema.js';
import type { MachineDeps, StepRow } from '../../machines/machine-deps.js';
import { messageFileReferences } from '../../runtime/conversations/message-file-references.js';
import type { OarStreamStore } from '../../runtime/oar/oar-stream-store.js';
import { turnProvenance } from '../../runtime/oar/turn-provenance.js';
import { stepScopeProjectId } from '../../state/projects/picked-project.js';
import { scheduleRowOfStep } from './coordinator-steps.js';
import { parseChiefTrigger } from './coordinator-store.js';
import type { CoordinatorTurnKind } from './oar-coordinator-supervisor.js';
import { eventReplyUnseen } from './steps.js';

export function resolveCoordinatorReplyFileSource(
  db: MachineDeps['db'],
  store: OarStreamStore,
  row: StepRow,
  assistantText: string,
): MessageFileSource | null {
  const fromSession = (sessionId: string): MessageFileSource | null => {
    const s = db
      .select({ id: session.id, machineId: session.machineId })
      .from(session)
      .where(eq(session.id, sessionId))
      .get();
    if (s === undefined || s.machineId === null) return null;
    const workspace = store.readSessionMetadata(s.id)?.workspaceFileInstance;
    if (workspace === undefined) return null;
    return {
      stepId: s.id,
      machineId: s.machineId,
      generation: null,
      workspace,
    };
  };

  const threadWorkers = db
    .select({ id: session.id, machineId: session.machineId })
    .from(session)
    .where(and(eq(session.kind, 'worker'), eq(session.parentChiefThreadId, row.buildId)))
    .orderBy(desc(session.updatedAt))
    .limit(10)
    .all();
  for (const worker of threadWorkers) {
    const source = fromSession(worker.id);
    if (source !== null) return source;
  }

  if (messageFileReferences(assistantText).length > 0) {
    const scopeProjectId = stepScopeProjectId(row);
    const candidates = db
      .select({
        id: session.id,
        machineId: session.machineId,
        projectId: todo.projectId,
      })
      .from(session)
      .leftJoin(todo, eq(todo.latestBuildId, session.id))
      .where(eq(session.kind, 'worker'))
      .orderBy(desc(session.updatedAt))
      .limit(20)
      .all();
    const scoped =
      scopeProjectId !== null
        ? candidates.filter((c) => c.projectId === scopeProjectId)
        : candidates;
    for (const candidate of scoped.length > 0 ? scoped : candidates) {
      if (candidate.machineId === null) continue;
      const workspace = store.readSessionMetadata(candidate.id)?.workspaceFileInstance;
      if (workspace !== undefined) {
        return {
          stepId: candidate.id,
          machineId: candidate.machineId,
          generation: null,
          workspace,
        };
      }
    }
  }

  return null;
}

export function turnKindForStep(row: StepRow): CoordinatorTurnKind {
  const trigger = parseChiefTrigger(row.prompt);
  if (trigger === 'user') return 'user';
  if (trigger === 'settle' || trigger === 'failed') return 'worker_completion';
  return 'automation_wake';
}

export function isUnseenWakeTurn(db: MachineDeps['db'], row: StepRow): boolean {
  return (
    eventReplyUnseen(db, row) &&
    !turnProvenance(row.prompt)?.startsWith('schedule:') &&
    scheduleRowOfStep(db, row) === undefined
  );
}
