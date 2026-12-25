import { randomUUID } from 'node:crypto';
import { flagStr, parsePositiveInt } from './args.js';
import { requestTaskApi, type TaskCliClientOptions } from './client.js';
import { TASK_CLI_EXIT, TaskCliError } from './errors.js';
import {
  type ChiefThreadSummary,
  conversationIdOf,
  formatMessageLine,
  type MessagesResponse,
  readStreamText,
  requireTaskId,
  resolveDefaultTeamId,
  type TaskCliIo,
  type TodoSummary,
} from './shared-types.js';

export type InspectSubcommand = 'artifacts' | 'helpers' | 'pr' | 'chat' | 'history';

interface ArtifactEntry {
  readonly fileName: string;
  readonly kind?: string;
  readonly attachmentId?: string;
  readonly sizeBytes?: number;
  readonly versionCount?: number;
  readonly source?: { readonly type?: string; readonly todoId?: string };
}

interface ArtifactsResponse {
  readonly entries: readonly ArtifactEntry[];
}

interface DesignResponse {
  readonly pages: readonly Record<string, unknown>[];
}

interface HelperSession {
  readonly id: string;
  readonly parentSessionId?: string | null;
  readonly status?: string;
  readonly runtime?: string;
  readonly workspaceMode?: string | null;
  readonly updatedAt?: number;
}

interface SessionsResponse {
  readonly sessions: readonly HelperSession[];
}

const DEFAULT_HISTORY_LIMIT = 50;

export async function executeInspectSubcommand(
  subcommand: InspectSubcommand,
  positional: readonly string[],
  flags: ReadonlyMap<string, string | true>,
  json: boolean,
  client: TaskCliClientOptions,
  io: TaskCliIo,
): Promise<number> {
  switch (subcommand) {
    case 'artifacts': {
      const taskId = requireTaskId(positional, io.command);
      const [artifactList, design] = await Promise.all([
        requestTaskApi<ArtifactsResponse>(client, 'GET', '/api/artifacts'),
        requestTaskApi<DesignResponse>(
          client,
          'GET',
          `/api/todos/${encodeURIComponent(taskId)}/design`,
        ),
      ]);
      const entries = artifactList.entries.filter(
        (entry) => entry.source?.type === 'task' && entry.source?.todoId === taskId,
      );
      const pages = design.pages ?? [];
      if (json) {
        io.writeOut(`${JSON.stringify({ ok: true, taskId, entries, pages })}\n`);
      } else if (entries.length === 0 && pages.length === 0) {
        io.writeOut(`No artifacts found for task ${taskId}.\n`);
      } else if (entries.length > 0) {
        const lines = entries.map(
          (entry) =>
            `${entry.fileName}\t${entry.kind ?? 'file'}\tv${entry.versionCount ?? 1}\t${entry.sizeBytes ?? 0}B\t${entry.attachmentId ?? ''}`,
        );
        io.writeOut(`${lines.join('\n')}\n`);
      } else {
        const lines = pages.map((page) => String(page.fileName ?? JSON.stringify(page)));
        io.writeOut(`${lines.join('\n')}\n`);
      }
      return TASK_CLI_EXIT.done;
    }
    case 'helpers': {
      const taskId = requireTaskId(positional, io.command);
      const todo = await requestTaskApi<TodoSummary>(
        client,
        'GET',
        `/api/todos/${encodeURIComponent(taskId)}`,
      );
      const parentSessionId = conversationIdOf(todo);
      let helpers: HelperSession[] = [];
      if (parentSessionId !== null) {
        const res = await requestTaskApi<SessionsResponse>(
          client,
          'GET',
          '/api/oar/sessions?kind=helper&limit=200',
        );
        helpers = res.sessions.filter((sess) => sess.parentSessionId === parentSessionId);
      }
      if (json) {
        io.writeOut(`${JSON.stringify({ ok: true, taskId, parentSessionId, helpers })}\n`);
      } else if (helpers.length === 0) {
        io.writeOut(`No helpers found for task ${taskId}.\n`);
      } else {
        const lines = helpers.map(
          (h) => `${h.id}\t${h.status ?? 'unknown'}\t${h.runtime ?? ''}\t${h.workspaceMode ?? ''}`,
        );
        io.writeOut(`${lines.join('\n')}\n`);
      }
      return TASK_CLI_EXIT.done;
    }
    case 'pr': {
      const taskId = requireTaskId(positional, io.command);
      const todo = await requestTaskApi<TodoSummary>(
        client,
        'GET',
        `/api/todos/${encodeURIComponent(taskId)}`,
      );
      let ship = todo.ship ?? null;
      const sessionId = conversationIdOf(todo);
      if (ship === null && sessionId !== null) {
        try {
          const sessRes = await requestTaskApi<{
            session?: { ship?: TodoSummary['ship'] };
          }>(client, 'GET', `/api/oar/sessions/${encodeURIComponent(sessionId)}`);
          ship = sessRes.session?.ship ?? null;
        } catch {
          // Ignore when sessionId is a legacy build id rather than an OAR session.
        }
      }
      const prUrl = ship?.prUrl ?? null;
      const payload = {
        ok: true,
        taskId,
        prUrl,
        ship,
        mergeConflict: todo.mergeConflict ?? null,
        sourceKind: todo.sourceKind ?? null,
        sourceRef: todo.sourceRef ?? null,
      };
      if (json) {
        io.writeOut(`${JSON.stringify(payload)}\n`);
      } else if (prUrl !== null) {
        io.writeOut(`${prUrl}\t${ship?.state ?? 'unknown'}\t${ship?.target ?? ''}\n`);
      } else if (ship !== null) {
        io.writeOut(
          `state=${ship.state ?? 'unknown'}${ship.target ? `\ttarget=${ship.target}` : ''}${ship.headSha ? `\thead=${ship.headSha}` : ''}${ship.reason ? `\treason=${ship.reason}` : ''}\n`,
        );
      } else {
        io.writeOut(`No PR or ship status found for task ${taskId}.\n`);
      }
      return TASK_CLI_EXIT.done;
    }
    case 'chat': {
      const wantsDash = positional.includes('-');
      const inlineText = positional
        .filter((part) => part !== '-')
        .join(' ')
        .trim();
      const stdinText =
        io.stdin !== undefined && (wantsDash || (!inlineText && io.stdinIsTty === false))
          ? (await readStreamText(io.stdin)).trim()
          : '';
      const content = [inlineText, stdinText].filter((s) => s.length > 0).join('\n\n');
      if (!content) {
        throw new TaskCliError('Message text is required.', TASK_CLI_EXIT.usage, 'MISSING_MESSAGE');
      }
      const teamId = await resolveDefaultTeamId(client);
      const res = await requestTaskApi<{
        thread?: { id?: string };
        message?: unknown;
      }>(client, 'POST', `/api/teams/${encodeURIComponent(teamId)}/chief/threads`, {
        content,
        clientMessageId: `cli-${randomUUID()}`,
      });
      const threadId = res.thread?.id ?? null;
      if (json) {
        io.writeOut(
          `${JSON.stringify({ ok: true, threadId, thread: res.thread ?? null, message: res.message ?? null })}\n`,
        );
      } else {
        io.writeOut(
          threadId !== null
            ? `Sent message to coordinator thread ${threadId}\n`
            : 'Sent message to coordinator\n',
        );
      }
      return TASK_CLI_EXIT.done;
    }
    case 'history': {
      const limit = parsePositiveInt(flagStr(flags, '--limit'), '--limit') ?? DEFAULT_HISTORY_LIMIT;
      const teamId = await resolveDefaultTeamId(client);
      const threads = await requestTaskApi<ChiefThreadSummary[]>(
        client,
        'GET',
        `/api/teams/${encodeURIComponent(teamId)}/chief/threads`,
      );
      const mainThread =
        threads.find((thread) => thread.projectId == null) ??
        [...threads].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0];
      if (mainThread === undefined) {
        if (json) {
          io.writeOut(`${JSON.stringify({ ok: true, threadId: null, messages: [] })}\n`);
        } else {
          io.writeOut('No coordinator history found.\n');
        }
        return TASK_CLI_EXIT.done;
      }
      const page = await requestTaskApi<MessagesResponse>(
        client,
        'GET',
        `/api/conversations/${encodeURIComponent(mainThread.id)}/messages?limit=${limit}`,
      );
      if (json) {
        io.writeOut(
          `${JSON.stringify({ ok: true, threadId: mainThread.id, messages: page.messages })}\n`,
        );
      } else if (page.messages.length === 0) {
        io.writeOut('No coordinator messages found.\n');
      } else {
        io.writeOut(`${page.messages.map(formatMessageLine).join('\n')}\n`);
      }
      return TASK_CLI_EXIT.done;
    }
  }
}
