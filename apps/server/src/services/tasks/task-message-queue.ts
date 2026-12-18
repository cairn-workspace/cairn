import { TASK_CLOSED } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { build, todo } from '../../db/schema.js';
import { HttpError, taskArchived } from '../../lib/errors.js';
import {
  coalesceClientMessage,
  findClientMessage,
  removedFromQueue,
} from '../conversations/client-message.js';
import { assertTodoWritable } from '../projects/project-writable.js';
import { type BuildDeps, type BuildSteerResult, sendBuildSteer } from './builds.js';
import {
  markAsQueuedSend,
  type QueuedMessageRow,
  queuedSendUnderKey,
  replacingStrandedSend,
  workerSessionById,
} from './queued-send.js';
import { threadSendUnderKey } from './thread-message.js';

export function readQueuedMessages(_db: Db, _conversationId: string): QueuedMessageRow[] {
  return [];
}

export interface QueuedTaskMessageResult {
  conversationId: string;
  message: {
    id: string;
    conversationId: string;
    content: string;
    deliverAfterStop: boolean;
    createdAt: number;
  };
}

export async function queueTaskMessage(
  deps: BuildDeps,
  conversationId: string,
  content: string,
  deliverAfterStop = false,
  clientMessageId?: string,
): Promise<BuildSteerResult | QueuedTaskMessageResult | { conversationId: string }> {
  const row = deps.db.select().from(build).where(eq(build.id, conversationId)).get();
  const sessionRow = row === undefined ? workerSessionById(deps.db, conversationId) : undefined;
  const task = row
    ? deps.db.select().from(todo).where(eq(todo.id, row.todoId)).get()
    : sessionRow !== undefined
      ? deps.db.select().from(todo).where(eq(todo.latestBuildId, sessionRow.id)).get()
      : undefined;
  const replied =
    task && clientMessageId !== undefined
      ? threadSendUnderKey(deps, task, clientMessageId)
      : undefined;
  if (replied !== undefined) return { conversationId: replied.conversationId };
  const earlier =
    task && clientMessageId !== undefined
      ? queuedSendUnderKey(deps.db, task.id, clientMessageId, deliverAfterStop)
      : undefined;
  if (earlier?.kind === 'cancelled') throw removedFromQueue();
  if (earlier?.kind === 'received')
    return earlier.answer as BuildSteerResult | QueuedTaskMessageResult;
  if (earlier === undefined) {
    const replay = findClientMessage<BuildSteerResult | QueuedTaskMessageResult>(
      deps.db,
      conversationId,
      clientMessageId,
    );
    if (replay !== undefined) return replay;
  }
  if (!row && sessionRow === undefined) throw new HttpError(404, `conversation ${conversationId}`);
  if (task) assertTodoWritable(deps.db, task);
  if (task?.phase === 'closed')
    throw new HttpError(409, 'Task cannot accept a queued message', TASK_CLOSED);
  if (!task) throw new HttpError(409, 'Task cannot accept a queued message');
  const runId = sessionRow?.id ?? task.latestBuildId ?? undefined;
  if (runId === undefined || task.latestBuildId !== runId)
    throw new HttpError(409, 'Task cannot accept a queued message');
  const send = () =>
    sendBuildSteer(
      deps,
      runId,
      { content, clientMessageId },
      {
        afterTurn: true,
        origin: 'user',
        beforeCommit: () => markAsQueuedSend(deps.db, runId, clientMessageId),
      },
    );
  return coalesceClientMessage(deps.db, task.id, clientMessageId, () =>
    replacingStrandedSend<BuildSteerResult | QueuedTaskMessageResult | { conversationId: string }>(
      deps.db,
      task.id,
      { clientMessageId, content, sendNow: deliverAfterStop },
      send,
    ),
  );
}

export async function deliverQueuedMessage(
  _deps: BuildDeps,
  _conversationId: string,
  _messageId: string,
  _steer: boolean,
): Promise<{ conversationId: string }> {
  throw new HttpError(409, 'Queued message was already delivered');
}

export function cancelQueuedMessage(deps: BuildDeps, conversationId: string, messageId: string) {
  void deps;
  void messageId;
  return { conversationId };
}

export function editQueuedMessage(
  _deps: BuildDeps,
  _conversationId: string,
  _messageId: string,
  _content: string,
) {
  throw new HttpError(409, 'Queued message was already delivered');
}

export async function drainTaskMessageQueue(
  _deps: BuildDeps,
  _conversationId: string,
): Promise<void> {}
