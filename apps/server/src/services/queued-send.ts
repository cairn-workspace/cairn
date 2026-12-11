import {
  type MachineStreamEvent,
  machineOarWorkerAbortEventSchema,
  machineOarWorkerDisposeEventSchema,
  machineOarWorkerEventSchema,
  machineOarWorkerInputEventSchema,
  machineOarWorkerStopTaskEventSchema,
  type SecretBox,
  type ThreadMessageDelivery,
} from '@cairn/shared';
import { and, eq, inArray } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { build, clientMessage, machine, project, session, todo } from '../db/schema.js';
import { HttpError } from '../lib/errors.js';
import { nowMs } from '../lib/ids.js';
import { completeClientMessage, findClientMessage, removedFromQueue } from './client-message.js';
import type { MachineWakeHub } from './machine-wake-hub.js';
import {
  runnersInProtocolWindow,
  workerDispatchEnv,
  workerDispatchSecretNames,
} from './oar-worker-dispatch.js';

export interface QueuedReceipt {
  via: 'queue';
  conversationId: string;
  delivered?: ThreadMessageDelivery;
  message: { id: string };
  cancelled?: true;
}

export type QueuedSend =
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

export function latestStepStatus(
  db: Db,
  conversationId: string,
): NonNullable<ReturnType<typeof workerSessionById>>['status'] | undefined {
  return workerSessionById(db, conversationId)?.status;
}

export function buildsOf(db: Db, todoId: string): string[] {
  return db
    .select({ id: build.id })
    .from(build)
    .where(eq(build.todoId, todoId))
    .all()
    .map((row) => row.id);
}

export function moveQueuedMessages(
  _db: Db,
  _fromConversationId: string,
  _toConversationId: string,
): void {
  // OAR runners own delivery order inside the live session, so the server has no parked rows to move.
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

export function forgetCancelledSend(db: Db, todoId: string, messageId: string): void {
  const receipts = db
    .select()
    .from(clientMessage)
    .where(inArray(clientMessage.scopeId, buildsOf(db, todoId)))
    .all()
    .filter((entry) => isQueuedReceipt(entry.response) && entry.response.message.id === messageId);
  for (const entry of receipts)
    db.update(clientMessage)
      .set({ response: { ...(entry.response as QueuedReceipt), cancelled: true } })
      .where(
        and(
          eq(clientMessage.scopeId, entry.scopeId),
          eq(clientMessage.clientMessageId, entry.clientMessageId),
        ),
      )
      .run();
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

export function sentByResend(_db: Db, _todoId: string, _messageId: string): boolean {
  return false;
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

export const LIVE_OAR_SESSION_STATUSES = ['opening', 'active', 'warm_idle'] as const;
export type LiveOarSessionStatus = (typeof LIVE_OAR_SESSION_STATUSES)[number];

export function isLiveOarSessionStatus(status: string): status is LiveOarSessionStatus {
  return (LIVE_OAR_SESSION_STATUSES as readonly string[]).includes(status);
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

export function liveWorkerSessionForTodo(
  db: Db,
  row: { latestBuildId: string | null },
): ReturnType<typeof workerSessionById> {
  const linked = workerSessionForTodo(db, row);
  return linked !== undefined && isLiveOarSessionStatus(linked.status) ? linked : undefined;
}

type OarMachineChannel = Pick<MachineWakeHub, 'isConnected' | 'sendToMachine'>;

export interface OarSessionControlDeps {
  machineHub?: OarMachineChannel;
  secretBox?: SecretBox;
}

function requireConnectedOarMachine(
  deps: OarSessionControlDeps,
  row: { machineId: string | null },
): { machineId: string; machineHub: OarMachineChannel } {
  if (row.machineId == null || deps.machineHub === undefined) {
    throw new HttpError(409, 'OAR session has no connected runner');
  }
  if (!deps.machineHub.isConnected(row.machineId)) {
    throw new HttpError(409, 'OAR runner is offline');
  }
  return { machineId: row.machineId, machineHub: deps.machineHub };
}

export function relayOarWorkerInput(
  deps: OarSessionControlDeps,
  row: { id: string; machineId: string | null; status: string; runEpoch: number },
  text: string,
  clientMessageId?: string,
): void {
  if (!isLiveOarSessionStatus(row.status)) {
    throw new HttpError(409, `OAR session is ${row.status}`);
  }
  const target = requireConnectedOarMachine(deps, row);
  const event = machineOarWorkerInputEventSchema.parse({
    type: 'oar.worker.input',
    sessionId: row.id,
    runEpoch: row.runEpoch,
    text,
    ...(clientMessageId !== undefined ? { clientMessageId } : {}),
  });
  if (!target.machineHub.sendToMachine(target.machineId, event)) {
    throw new HttpError(409, 'OAR runner is offline');
  }
}

export function dispatchOarWorkerSession(
  deps: OarSessionControlDeps & { db: Db },
  input: {
    sessionId: string;
    teamId: string;
    projectId: string | null;
    prompt: string;
    appendSystemPrompt?: string | null;
    clientMessageId?: string;
  },
): { machineId: string; runEpoch: number } {
  if (deps.machineHub === undefined) throw new HttpError(503, 'machine control is unavailable');
  const previous = workerSessionById(deps.db, input.sessionId);
  if (previous !== undefined && ['opening', 'active'].includes(previous.status)) {
    throw new HttpError(409, 'OAR worker session is already running');
  }
  const candidates = runnersInProtocolWindow(
    deps.db
      .select()
      .from(machine)
      .where(eq(machine.teamId, input.teamId))
      .all()
      .filter(
        (row) => row.online && row.retiredAt === null && deps.machineHub?.isConnected(row.id),
      ),
  );
  const preferred =
    previous?.machineId != null
      ? candidates.find((row) => row.id === previous.machineId)
      : undefined;
  const target = preferred ?? candidates[0];
  if (target === undefined) throw new HttpError(409, 'No online runner is available');
  const now = nowMs();
  const runEpoch = (previous?.runEpoch ?? 0) + 1;
  const dispatchClientMessageId = input.clientMessageId ?? input.sessionId;
  if (previous === undefined) {
    deps.db
      .insert(session)
      .values({
        id: input.sessionId,
        teamId: input.teamId,
        kind: 'worker',
        runtime: 'antigravity',
        machineId: target.id,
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
  const projectRow =
    input.projectId == null
      ? undefined
      : deps.db.select().from(project).where(eq(project.id, input.projectId)).get();
  const env = workerDispatchEnv(deps.db, deps.secretBox, input.teamId, input.projectId);
  const secretNames = workerDispatchSecretNames(
    deps.db,
    deps.secretBox,
    input.teamId,
    input.projectId,
  );
  const event = machineOarWorkerEventSchema.parse({
    type: 'oar.worker',
    sessionId: input.sessionId,
    runtime: 'antigravity',
    prompt: input.prompt,
    cwd: projectRow?.localPath ?? '/',
    ...(input.appendSystemPrompt != null && input.appendSystemPrompt !== ''
      ? { appendSystemPrompt: input.appendSystemPrompt }
      : {}),
    ...(env !== undefined ? { env } : {}),
    ...(secretNames !== undefined ? { secretNames } : {}),
    runEpoch,
    clientMessageId: dispatchClientMessageId,
  });
  if (!deps.machineHub.sendToMachine(target.id, event)) {
    throw new HttpError(409, 'OAR runner is offline');
  }
  return { machineId: target.id, runEpoch };
}

export type OarWorkerControlKind = 'abort' | 'dispose' | 'stopTask';

export function sendOarWorkerControl(
  deps: OarSessionControlDeps,
  row: { id: string; machineId: string | null; status: string; runEpoch: number },
  control: OarWorkerControlKind,
  options: { reason?: string; offlineTolerant?: boolean; taskId?: string } = {},
): boolean {
  if (control === 'stopTask' && options.taskId === undefined) {
    throw new HttpError(400, 'stopTask requires taskId');
  }
  if (!isLiveOarSessionStatus(row.status)) return false;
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

export function settleOarSessionAfterControl(
  db: Db,
  sessionId: string,
  control: Exclude<OarWorkerControlKind, 'stopTask'>,
): void {
  const now = nowMs();
  db.update(session)
    .set({
      status: control === 'dispose' ? 'disposed' : 'failed',
      closedAt: now,
      updatedAt: now,
    })
    .where(eq(session.id, sessionId))
    .run();
}
