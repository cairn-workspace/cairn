import { createCairnApiClient } from '../../protocol/client-api/index.js';
import { flagStr, taskCliUsage } from './args.js';
import { readTargetThreadOrProject, requireCoordinatorThreadId } from './chat-commands.js';
import { type TaskCliClientOptions, taskApiTransport } from './client.js';
import { TASK_CLI_EXIT, TaskCliError } from './errors.js';
import { resolveDefaultTeamId, type TaskCliIo } from './shared-types.js';

interface MemoryEntry {
  readonly id: string;
  readonly projectId?: string | null;
  readonly title?: string;
  readonly layer?: string;
  readonly [key: string]: unknown;
}

interface CompactionSummaryBody {
  readonly lead?: string;
  readonly decisions?: readonly unknown[];
  readonly pending?: readonly unknown[];
  readonly [key: string]: unknown;
}

interface CompactionResponse {
  readonly markerId?: string;
  readonly empty?: boolean;
  readonly summary?: CompactionSummaryBody | null;
  readonly [key: string]: unknown;
}

export async function executeMemorySubcommand(
  positional: readonly string[],
  flags: ReadonlyMap<string, string | true>,
  json: boolean,
  client: TaskCliClientOptions,
  io: TaskCliIo,
): Promise<number> {
  const [action, arg] = positional;
  if (action === 'ls') {
    const projectFilter = flagStr(flags, '--project')?.trim();
    if (projectFilter !== undefined && projectFilter.length === 0) {
      throw new TaskCliError('--project must be non-empty.', TASK_CLI_EXIT.usage, 'INVALID_OPTION');
    }
    const teamId = await resolveDefaultTeamId(client);
    const api = createCairnApiClient(taskApiTransport(client));
    const raw = await api.memories.ls<MemoryEntry[]>(teamId);
    const all = Array.isArray(raw) ? raw : [];
    const memories =
      projectFilter !== undefined ? all.filter((entry) => entry.projectId === projectFilter) : all;
    if (json) {
      io.writeOut(
        `${JSON.stringify({
          ok: true,
          teamId,
          ...(projectFilter !== undefined ? { projectId: projectFilter } : {}),
          memories,
        })}\n`,
      );
    } else if (memories.length === 0) {
      io.writeOut('No memories found.\n');
    } else {
      const lines = memories.map(
        (entry) =>
          `${entry.id}\t${entry.projectId ?? 'team'}\t${entry.layer ?? ''}\t${entry.title ?? ''}`,
      );
      io.writeOut(`${lines.join('\n')}\n`);
    }
    return TASK_CLI_EXIT.done;
  }

  if (action === 'compaction') {
    const compactionId = arg?.trim();
    if (!compactionId) {
      throw new TaskCliError(
        `Compaction ID is required.\n${taskCliUsage(io.command)}`,
        TASK_CLI_EXIT.usage,
        'MISSING_COMPACTION_ID',
      );
    }
    const target = readTargetThreadOrProject(flags);
    const teamId = await resolveDefaultTeamId(client);
    const threadId = await requireCoordinatorThreadId(client, teamId, target);
    const api = createCairnApiClient(taskApiTransport(client));
    const res = await api.chief.compaction<CompactionResponse>(teamId, threadId, compactionId);
    if (json) {
      io.writeOut(`${JSON.stringify({ ok: true, threadId, ...res })}\n`);
    } else if (res.empty || !res.summary) {
      io.writeOut(`Compaction ${compactionId} is empty.\n`);
    } else {
      const lead = res.summary.lead?.trim() ?? '';
      const decisions = res.summary.decisions?.length ?? 0;
      const pending = res.summary.pending?.length ?? 0;
      io.writeOut(
        `${lead || `Compaction ${compactionId}`} (decisions=${decisions}, pending=${pending})\n`,
      );
    }
    return TASK_CLI_EXIT.done;
  }

  throw new TaskCliError(
    `Unknown memory subcommand${action ? `: ${action}` : ''}.\n${taskCliUsage(io.command)}`,
    TASK_CLI_EXIT.usage,
    'INVALID_SUBCOMMAND',
  );
}
