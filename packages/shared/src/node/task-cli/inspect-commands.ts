import { createCairnApiClient } from '../../protocol/client-api/index.js';
import { executeAutoOpsSubcommand } from './auto-ops-command.js';
import { type TaskCliClientOptions, taskApiTransport } from './client.js';
import { TASK_CLI_EXIT } from './errors.js';
import {
  conversationIdOf,
  requireTaskId,
  type TaskCliIo,
  type TodoSummary,
} from './shared-types.js';

export type InspectSubcommand = 'artifacts' | 'helpers' | 'pr';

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

const DEFAULT_TASK_OUTPUT_LIMIT = 200;

export async function executeInspectSubcommand(
  subcommand: InspectSubcommand,
  positional: readonly string[],
  flags: ReadonlyMap<string, string | true>,
  json: boolean,
  client: TaskCliClientOptions,
  io: TaskCliIo,
): Promise<number> {
  const api = createCairnApiClient(taskApiTransport(client));
  switch (subcommand) {
    case 'artifacts': {
      if (positional[0] === 'ls') {
        return executeAutoOpsSubcommand('artifacts', positional, flags, client, io);
      }
      const taskId = requireTaskId(positional, io.command);
      await api.todos.get<TodoSummary>(taskId);
      const [artifactList, design] = await Promise.all([
        api.artifacts.ls<ArtifactsResponse>(),
        api.todos.design<DesignResponse>(taskId),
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
      const todo = await api.todos.get<TodoSummary>(taskId);
      const parentSessionId = conversationIdOf(todo);
      let helpers: HelperSession[] = [];
      if (parentSessionId !== null) {
        const res = await api.oar.sessions<SessionsResponse>({
          kind: 'helper',
          limit: DEFAULT_TASK_OUTPUT_LIMIT,
        });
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
      const todo = await api.todos.get<TodoSummary>(taskId);
      let ship = todo.ship ?? null;
      const sessionId = conversationIdOf(todo);
      if (ship === null && sessionId !== null) {
        try {
          const sessRes = await api.oar.session<{
            session?: { ship?: TodoSummary['ship'] };
          }>(sessionId);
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
  }
}
