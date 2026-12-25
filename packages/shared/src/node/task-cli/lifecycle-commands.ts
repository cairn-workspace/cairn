import { requestTaskApi, type TaskCliClientOptions } from './client.js';
import { TASK_CLI_EXIT, TaskCliError } from './errors.js';
import {
  conversationIdOf,
  requireTaskId,
  type TaskCliIo,
  type TodoSummary,
} from './shared-types.js';

export type LifecycleSubcommand = 'stop' | 'cancel' | 'retry' | 'archive';

interface StopSessionResult {
  readonly ok?: boolean;
  readonly aborted?: boolean;
  readonly status?: string;
  readonly sent?: boolean;
}

export async function executeLifecycleSubcommand(
  subcommand: LifecycleSubcommand,
  positional: readonly string[],
  json: boolean,
  client: TaskCliClientOptions,
  io: TaskCliIo,
): Promise<number> {
  const taskId = requireTaskId(positional, io.command);

  switch (subcommand) {
    case 'stop': {
      const todo = await requestTaskApi<TodoSummary>(
        client,
        'GET',
        `/api/todos/${encodeURIComponent(taskId)}`,
      );
      const sessionId = conversationIdOf(todo);
      if (sessionId === null) {
        throw new TaskCliError(
          `Task ${taskId} has no active session to stop.`,
          TASK_CLI_EXIT.failed,
          'NO_ACTIVE_SESSION',
        );
      }
      const res = await requestTaskApi<StopSessionResult>(
        client,
        'POST',
        `/api/oar/sessions/${encodeURIComponent(sessionId)}/stop`,
      );
      if (json) {
        io.writeOut(`${JSON.stringify({ ok: true, taskId, sessionId, ...res })}\n`);
      } else {
        const status = res.status ?? 'stopped';
        const verb = res.aborted === false ? 'already' : 'status:';
        io.writeOut(`Stopped task ${taskId} (${sessionId}) — ${verb} ${status}\n`);
      }
      return TASK_CLI_EXIT.done;
    }
    case 'cancel': {
      const todo = await requestTaskApi<TodoSummary>(
        client,
        'GET',
        `/api/todos/${encodeURIComponent(taskId)}`,
      );
      if (todo.phase === 'closed') {
        if (json) {
          io.writeOut(
            `${JSON.stringify({ ok: true, taskId, phase: 'closed', alreadyClosed: true, todo })}\n`,
          );
        } else {
          io.writeOut(`Task ${taskId} is already closed\n`);
        }
        return TASK_CLI_EXIT.done;
      }
      const updated = await requestTaskApi<TodoSummary>(
        client,
        'PATCH',
        `/api/todos/${encodeURIComponent(taskId)}`,
        { phase: 'closed' },
      );
      if (json) {
        io.writeOut(
          `${JSON.stringify({ ok: true, taskId, phase: updated.phase, todo: updated })}\n`,
        );
      } else {
        io.writeOut(`Cancelled task ${taskId} (${updated.phase})\n`);
      }
      return TASK_CLI_EXIT.done;
    }
    case 'retry': {
      const result = await requestTaskApi<unknown>(
        client,
        'POST',
        `/api/todos/${encodeURIComponent(taskId)}/orchestrate`,
      );
      if (json) {
        io.writeOut(`${JSON.stringify({ ok: true, taskId, result })}\n`);
      } else {
        io.writeOut(`Retried task ${taskId}\n`);
      }
      return TASK_CLI_EXIT.done;
    }
    case 'archive': {
      const updated = await requestTaskApi<TodoSummary>(
        client,
        'POST',
        `/api/todos/${encodeURIComponent(taskId)}/archive`,
      );
      if (json) {
        io.writeOut(
          `${JSON.stringify({
            ok: true,
            taskId,
            archivedAt: updated.archivedAt ?? null,
            todo: updated,
          })}\n`,
        );
      } else {
        io.writeOut(`Archived task ${taskId}\n`);
      }
      return TASK_CLI_EXIT.done;
    }
  }
}
