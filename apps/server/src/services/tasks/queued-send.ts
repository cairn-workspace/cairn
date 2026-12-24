import {
  isEndedOarSessionStatus,
  type MachineStreamEvent,
  machineOarWorkerAbortEventSchema,
  machineOarWorkerDisposeEventSchema,
  machineOarWorkerStopTaskEventSchema,
  type ThreadMessageDelivery,
} from '@cairn/shared';
import { and, eq, inArray } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { build, clientMessage, session, todo } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { nowMs } from '../../lib/ids.js';
import {
  completeClientMessage,
  findClientMessage,
  removedFromQueue,
} from '../conversations/client-message.js';
import type { MachineWakeHub } from '../machines/machine-wake-hub.js';
import {
  buildOarWorkerEvent,
  grantWorkerAttachments,
  isLiveOarInputStatus,
  LIVE_OAR_INPUT_STATUSES,
  type OarWorkerDispatchDeps,
  resolveOarWorkerRunner,
  resolveWorkerRoute,
  workerAccountOnRunner,
} from '../oar/oar-worker-dispatch.js';

interface QueuedReceipt {
  via: 'queue';
  conversationId: string;
  delivered?: ThreadMessageDelivery;
  message: { id: string };
  cancelled?: true;
}

type QueuedSend =
  | {
      kind: 'received';
      conversationId: string;
      delivered: ThreadMessageDelivery;
      answer: object;
      waitingMessageId?: string;
    }
  | { kind: 'stranded'; scopeId: string; messageId: string }
  | { kind: 'cancelled' };

// Shape callers still carry after the legacy queue table was retired.
export type QueuedMessageRow = {
  id: string;
  conversationId: string;
  content: string;
  deliverAfterStop: boolean;
  error: string | null;
  sentByAgent: boolean | null;
  clientMessageId: string | null;
  createdAt: number;
};

export function buildsOf(db: Db, todoId: string): string[] {
  return db
    .select({ id: build.id })
    .from(build)
    .where(eq(build.todoId, todoId))
    .all()
    .map((row) => row.id);
}

function isQueuedReceipt(response: unknown): response is QueuedReceipt {
  return (
    response !== null && typeof response === 'object' && (response as QueuedReceipt).via === 'queue'
  );
}

export function nestedLedgerId(todoId: string, clientMessageId: string): string {
  return `nested:${todoId}:${clientMessageId}`;
}

export function externalClientMessageId(explicit?: string, ledgerKey?: string): string | undefined {
  if (explicit !== undefined) return explicit;
  return ledgerKey !== undefined && !ledgerKey.startsWith('nested:') ? ledgerKey : undefined;
}

export function markAsQueuedSend(
  db: Db,
  scopeId: string,
  clientMessageId: string | undefined,
): void {
  const stored = findClientMessage<object>(db, scopeId, clientMessageId);
  if (stored === undefined) return;
  completeClientMessage(db, scopeId, clientMessageId, { ...stored, via: 'queue' });
}

export function queuedSendUnderKey(
  db: Db,
  todoId: string,
  clientMessageId: string,
  _sendNow = false,
): QueuedSend | undefined {
  const task = db.select().from(todo).where(eq(todo.id, todoId)).get();
  const scopes = buildsOf(db, todoId);
  if (task === undefined || scopes.length === 0) return undefined;
  const found = db
    .select({ scopeId: clientMessage.scopeId, response: clientMessage.response })
    .from(clientMessage)
    .where(
      and(
        eq(clientMessage.clientMessageId, clientMessageId),
        inArray(clientMessage.scopeId, scopes),
      ),
    )
    .all()
    .find((entry) => isQueuedReceipt(entry.response));
  if (found === undefined) return undefined;
  const { via: _via, cancelled, ...answer } = found.response as QueuedReceipt;
  if (cancelled) return { kind: 'cancelled' };
  if (answer.delivered !== undefined)
    return {
      kind: 'received',
      conversationId: answer.conversationId,
      delivered: answer.delivered,
      answer,
    };
  // Queue rows were retired, so a stored receipt can only mean the message was steered.
  const conversationId = task.latestBuildId ?? answer.conversationId;
  return { kind: 'received', conversationId, delivered: 'steer', answer: { conversationId } };
}

export function refuseRemovedSend(db: Db, todoId: string, clientMessageId: string): void {
  const removed = db
    .select({ response: clientMessage.response })
    .from(clientMessage)
    .where(
      and(
        eq(clientMessage.clientMessageId, clientMessageId),
        inArray(clientMessage.scopeId, buildsOf(db, todoId)),
      ),
    )
    .all()
    .some((entry) => isQueuedReceipt(entry.response) && entry.response.cancelled === true);
  if (removed) throw removedFromQueue();
}

export interface Replacement {
  messageId: string;
  commit: () => void;
}

export async function replacingStrandedSend<T>(
  db: Db,
  todoId: string,
  resend: { clientMessageId?: string; content: string; sendNow?: boolean },
  send: (replacement?: Replacement) => Promise<T>,
): Promise<T> {
  if (resend.clientMessageId === undefined) return send();
  const found = queuedSendUnderKey(db, todoId, resend.clientMessageId, resend.sendNow);
  if (found?.kind === 'cancelled') throw removedFromQueue();
  return send();
}

const LIVE_OAR_SESSION_STATUSES = LIVE_OAR_INPUT_STATUSES;
type LiveOarSessionStatus = (typeof LIVE_OAR_SESSION_STATUSES)[number];

export function isLiveOarSessionStatus(status: string): status is LiveOarSessionStatus {
  return isLiveOarInputStatus(status);
}

export function workerSessionById(db: Db, sessionId: string) {
  return db
    .select()
    .from(session)
    .where(and(eq(session.id, sessionId), eq(session.kind, 'worker')))
    .get();
}

export function workerSessionForTodo(
  db: Db,
  row: { latestBuildId: string | null },
): ReturnType<typeof workerSessionById> {
  if (row.latestBuildId == null) return undefined;
  return workerSessionById(db, row.latestBuildId);
}

export function workerSessionForBuild(
  db: Db,
  buildRow: { id: string; todoId?: string },
): ReturnType<typeof workerSessionById> {
  const exact = workerSessionById(db, buildRow.id);
  if (exact !== undefined || buildRow.todoId === undefined) return exact;
  const task = db.select().from(todo).where(eq(todo.id, buildRow.todoId)).get();
  return task === undefined ? undefined : workerSessionForTodo(db, task);
}

export function liveWorkerSessionForBuild(
  db: Db,
  buildRow: { id: string; todoId?: string },
): ReturnType<typeof workerSessionById> {
  const row = workerSessionForBuild(db, buildRow);
  return row !== undefined && isLiveOarSessionStatus(row.status) ? row : undefined;
}

type OarMachineChannel = Pick<MachineWakeHub, 'isConnected' | 'sendToMachine'>;

export interface OarSessionControlDeps {
  machineHub?: OarMachineChannel;
}

export function dispatchOarWorkerSession(
  deps: OarSessionControlDeps & {
    db: Db;
    oarWorkers?: (() => OarWorkerDispatchDeps) | undefined;
  },
  input: {
    sessionId: string;
    teamId: string;
    projectId: string | null;
    prompt: string;
    clientMessageId?: string;
    grantAttachmentTexts?: readonly string[];
  },
): { machineId: string; runEpoch: number } {
  const dispatchDeps = deps.oarWorkers?.();
  if (dispatchDeps === undefined) {
    throw new HttpError(503, 'OAR worker dispatch is unavailable.');
  }
  const previous = workerSessionById(deps.db, input.sessionId);
  if (previous?.status === 'stopping') {
    throw new HttpError(409, 'Worker is stopping');
  }
  if (previous !== undefined && ['opening', 'active'].includes(previous.status)) {
    throw new HttpError(409, 'OAR worker session is already running');
  }
  const now = nowMs();
  const runEpoch = (previous?.runEpoch ?? 0) + 1;
  let route: ReturnType<typeof resolveWorkerRoute> | undefined;
  let runtime: ReturnType<typeof resolveWorkerRoute>['runtime'];
  let model: string | undefined;
  if (previous === undefined) {
    route = resolveWorkerRoute(deps.db, input.teamId);
    runtime = route.runtime;
    model = route.model;
  } else {
    runtime = previous.runtime;
    model = dispatchDeps.store.readSessionMetadata(previous.id)?.model;
  }
  const selectTarget = () => {
    if (previous?.machineId != null) {
      try {
        return resolveOarWorkerRunner(dispatchDeps, previous.machineId, { runtime, model });
      } catch {
        return resolveOarWorkerRunner(dispatchDeps, undefined, { runtime, model });
      }
    }
    return resolveOarWorkerRunner(dispatchDeps, undefined, { runtime, model });
  };
  const target = selectTarget();
  const dispatchClientMessageId = input.clientMessageId ?? input.sessionId;
  if (previous === undefined) {
    deps.db
      .insert(session)
      .values({
        id: input.sessionId,
        teamId: input.teamId,
        kind: 'worker',
        runtime,
        machineId: target.id,
        projectId: input.projectId,
        dispatchClientMessageId,
        status: 'opening',
        runEpoch,
        nextGlobalSeq: 1,
        epochCursors: {},
        checkpointEveryRecords: 1000,
        createdAt: now,
        updatedAt: now,
      })
      .run();
  } else {
    deps.db
      .update(session)
      .set({
        machineId: target.id,
        projectId: previous.projectId ?? input.projectId,
        dispatchClientMessageId,
        status: 'opening',
        runtimeSessionId: null,
        runEpoch,
        closedAt: null,
        updatedAt: now,
      })
      .where(eq(session.id, input.sessionId))
      .run();
  }
  if (input.grantAttachmentTexts !== undefined && input.grantAttachmentTexts.length > 0) {
    try {
      grantWorkerAttachments(dispatchDeps, input.sessionId, {
        texts: input.grantAttachmentTexts,
        verify: true,
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      console.warn(
        `[queued-send] grant worker attachments failed for session ${input.sessionId}: ${detail}`,
      );
    }
  }
  const effectiveAccountId =
    route?.accountId ?? workerAccountOnRunner(dispatchDeps, target, runtime, model);
  const event = buildOarWorkerEvent(dispatchDeps, {
    sessionId: input.sessionId,
    runtime,
    prompt: input.prompt,
    runEpoch,
    clientMessageId: dispatchClientMessageId,
    projectId: input.projectId,
    runner: target,
    ...(model !== undefined ? { model } : {}),
    ...(effectiveAccountId !== undefined ? { accountId: effectiveAccountId } : {}),
  });
  if (!dispatchDeps.machineHub.sendToMachine(target.id, event)) {
    throw new HttpError(409, 'OAR runner is offline');
  }
  return { machineId: target.id, runEpoch };
}

type OarWorkerControlKind = 'abort' | 'dispose' | 'stopTask';

export { isEndedOarSessionStatus };

export function sendOarWorkerControl(
  deps: OarSessionControlDeps,
  row: { id: string; machineId: string | null; status: string; runEpoch: number },
  control: OarWorkerControlKind,
  options: { reason?: string; offlineTolerant?: boolean; taskId?: string } = {},
): boolean {
  if (control === 'stopTask' && options.taskId === undefined) {
    throw new HttpError(400, 'stopTask requires taskId');
  }
  if (
    control === 'abort' ? isEndedOarSessionStatus(row.status) : !isLiveOarSessionStatus(row.status)
  )
    return false;
  if (
    row.machineId == null ||
    deps.machineHub === undefined ||
    !deps.machineHub.isConnected(row.machineId)
  ) {
    if (options.offlineTolerant === true) return false;
    throw new HttpError(409, 'OAR runner is offline');
  }
  const target = { machineId: row.machineId, machineHub: deps.machineHub };
  let event: MachineStreamEvent;
  if (control === 'stopTask') {
    event = machineOarWorkerStopTaskEventSchema.parse({
      type: 'oar.worker.stopTask',
      sessionId: row.id,
      runEpoch: row.runEpoch,
      taskId: options.taskId,
    });
  } else if (control === 'dispose') {
    event = machineOarWorkerDisposeEventSchema.parse({
      type: 'oar.worker.dispose',
      sessionId: row.id,
      runEpoch: row.runEpoch,
      ...(options.reason !== undefined ? { reason: options.reason } : {}),
    });
  } else {
    event = machineOarWorkerAbortEventSchema.parse({
      type: 'oar.worker.abort',
      sessionId: row.id,
      runEpoch: row.runEpoch,
      ...(options.reason !== undefined ? { reason: options.reason } : {}),
    });
  }
  if (!target.machineHub.sendToMachine(target.machineId, event)) {
    if (options.offlineTolerant === true) return false;
    throw new HttpError(409, 'OAR runner is offline');
  }
  return true;
}
