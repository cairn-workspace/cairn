import { randomUUID } from 'node:crypto';
import { flagBool, flagStr, parsePositiveInt } from './args.js';
import { requestTaskApi, type TaskCliClientOptions } from './client.js';
import { TASK_CLI_EXIT, TaskCliError } from './errors.js';
import {
  extractPendingCardsFromMessages,
  type PendingCardEntry,
  parseCardContent,
} from './questions-commands.js';
import {
  type ChiefThreadSummary,
  formatMessageLine,
  type MessageSummary,
  type MessagesResponse,
  readStreamText,
  resolveDefaultTeamId,
  type TaskCliIo,
} from './shared-types.js';

export type ChiefSubcommand = 'chat' | 'history' | 'stop-chat' | 'steer' | 'memory';

const DEFAULT_HISTORY_LIMIT = 50;
const DEFAULT_CHAT_POLL_MS = 500;
const DEFAULT_CHAT_WAIT_TIMEOUT_MS = 10 * 60 * 1000;

interface ChiefThreadDetail extends ChiefThreadSummary {
  readonly activeRun?: unknown;
  readonly turnRunning?: boolean;
}

interface MemoryRecordSummary {
  readonly id: string;
  readonly title?: string;
  readonly content?: string;
  readonly projectId?: string | null;
  readonly layer?: string;
  readonly updatedAt?: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function resolveChiefThreadId(
  client: TaskCliClientOptions,
  teamId: string,
  opts: { threadId?: string; projectId?: string },
): Promise<string | null> {
  if (opts.threadId !== undefined) return opts.threadId;
  const threads = await requestTaskApi<ChiefThreadSummary[]>(
    client,
    'GET',
    `/api/teams/${encodeURIComponent(teamId)}/chief/threads`,
  );
  if (opts.projectId !== undefined) {
    const match = threads.find((t) => t.projectId === opts.projectId);
    return match?.id ?? null;
  }
  const mainThread =
    threads.find((thread) => thread.projectId == null) ??
    [...threads].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0];
  return mainThread?.id ?? null;
}

async function requireChiefThreadId(
  client: TaskCliClientOptions,
  teamId: string,
  flags: ReadonlyMap<string, string | true>,
): Promise<string> {
  const threadId = flagStr(flags, '--thread');
  const projectId = flagStr(flags, '--project');
  const resolved = await resolveChiefThreadId(client, teamId, {
    ...(threadId !== undefined ? { threadId } : {}),
    ...(projectId !== undefined ? { projectId } : {}),
  });
  if (resolved === null) {
    throw new TaskCliError(
      projectId !== undefined
        ? `No coordinator thread found for project ${projectId}.`
        : 'No coordinator thread found.',
      TASK_CLI_EXIT.failed,
      'THREAD_NOT_FOUND',
    );
  }
  return resolved;
}

async function waitForChiefTurn(
  client: TaskCliClientOptions,
  teamId: string,
  threadId: string,
  sentMessageId: string | null,
  sentCreatedAt: number | null,
  opts: { pollMs: number; timeoutMs: number },
): Promise<{
  thread: ChiefThreadDetail;
  assistantMessages: MessageSummary[];
  pendingQuestions: PendingCardEntry[];
}> {
  const deadline = Date.now() + opts.timeoutMs;
  let latest: ChiefThreadDetail;
  for (;;) {
    latest = await requestTaskApi<ChiefThreadDetail>(
      client,
      'GET',
      `/api/teams/${encodeURIComponent(teamId)}/chief/threads/${encodeURIComponent(threadId)}`,
    );
    const active = latest.activeRun !== null && latest.activeRun !== undefined;
    if (!active) break;
    if (Date.now() >= deadline) {
      throw new TaskCliError(
        `Timed out waiting for coordinator thread ${threadId} after ${opts.timeoutMs}ms.`,
        TASK_CLI_EXIT.timeout,
        'TIMEOUT',
      );
    }
    await sleep(opts.pollMs);
  }
  const page = await requestTaskApi<MessagesResponse>(
    client,
    'GET',
    `/api/conversations/${encodeURIComponent(threadId)}/messages?limit=200`,
  );
  const idx = sentMessageId !== null ? page.messages.findIndex((m) => m.id === sentMessageId) : -1;
  const tail =
    idx >= 0
      ? page.messages.slice(idx + 1)
      : sentCreatedAt !== null
        ? page.messages.filter((m) => (m.createdAt ?? 0) >= sentCreatedAt)
        : page.messages;
  const pendingQuestions = extractPendingCardsFromMessages(threadId, tail);
  const assistantMessages = tail.filter(
    (m) => m.role === 'assistant' && parseCardContent(m.content) === null,
  );
  return { thread: latest, assistantMessages, pendingQuestions };
}

export async function executeChiefSubcommand(
  subcommand: ChiefSubcommand,
  positional: readonly string[],
  flags: ReadonlyMap<string, string | true>,
  json: boolean,
  client: TaskCliClientOptions,
  io: TaskCliIo,
): Promise<number> {
  const teamId = await resolveDefaultTeamId(client);

  switch (subcommand) {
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
      const projectId = flagStr(flags, '--project');
      let targetThreadId = flagStr(flags, '--thread');
      if (projectId !== undefined && targetThreadId === undefined) {
        const channel = await requestTaskApi<{ id: string }>(
          client,
          'POST',
          `/api/teams/${encodeURIComponent(teamId)}/chief/channels/${encodeURIComponent(projectId)}`,
          {},
        );
        targetThreadId = channel.id;
      }
      const sendBody: Record<string, unknown> = {
        content,
        clientMessageId: `cli-${randomUUID()}`,
      };
      if (projectId !== undefined) sendBody.projectId = projectId;
      if (targetThreadId !== undefined) sendBody.threadId = targetThreadId;
      const res = await requestTaskApi<{
        thread?: { id?: string };
        message?: MessageSummary;
      }>(client, 'POST', `/api/teams/${encodeURIComponent(teamId)}/chief/threads`, sendBody);
      const threadId = res.thread?.id ?? targetThreadId ?? null;
      const shouldWait = flagBool(flags, '--wait') && !flagBool(flags, '--no-wait');
      if (shouldWait) {
        if (threadId === null) {
          throw new TaskCliError(
            'Could not determine coordinator thread ID to wait on.',
            TASK_CLI_EXIT.failed,
            'MISSING_THREAD',
          );
        }
        const waited = await waitForChiefTurn(
          client,
          teamId,
          threadId,
          res.message?.id ?? null,
          typeof res.message?.createdAt === 'number' ? res.message.createdAt : null,
          {
            pollMs:
              parsePositiveInt(flagStr(flags, '--poll-ms'), '--poll-ms') ?? DEFAULT_CHAT_POLL_MS,
            timeoutMs:
              parsePositiveInt(flagStr(flags, '--timeout'), '--timeout') ??
              DEFAULT_CHAT_WAIT_TIMEOUT_MS,
          },
        );
        if (json) {
          io.writeOut(
            `${JSON.stringify({
              ok: true,
              threadId,
              thread: waited.thread,
              message: res.message ?? null,
              waited: true,
              assistantMessages: waited.assistantMessages,
              pendingQuestions: waited.pendingQuestions,
            })}\n`,
          );
        } else {
          for (const msg of waited.assistantMessages) {
            io.writeOut(`${formatMessageLine(msg)}\n`);
          }
          for (const q of waited.pendingQuestions) {
            const prompt = q.questions[0]?.question ?? q.questions[0]?.header ?? '';
            io.writeOut(`[question:${q.requestId}] ${prompt}\n`);
          }
          if (waited.assistantMessages.length === 0 && waited.pendingQuestions.length === 0) {
            io.writeOut(`Coordinator turn completed on thread ${threadId}\n`);
          }
        }
        return TASK_CLI_EXIT.done;
      }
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
      const threadFlag = flagStr(flags, '--thread');
      const projectFlag = flagStr(flags, '--project');
      const threadId = await resolveChiefThreadId(client, teamId, {
        ...(threadFlag !== undefined ? { threadId: threadFlag } : {}),
        ...(projectFlag !== undefined ? { projectId: projectFlag } : {}),
      });
      if (threadId === null) {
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
        `/api/conversations/${encodeURIComponent(threadId)}/messages?limit=${limit}`,
      );
      if (json) {
        io.writeOut(`${JSON.stringify({ ok: true, threadId, messages: page.messages })}\n`);
      } else if (page.messages.length === 0) {
        io.writeOut('No coordinator messages found.\n');
      } else {
        io.writeOut(`${page.messages.map(formatMessageLine).join('\n')}\n`);
      }
      return TASK_CLI_EXIT.done;
    }
    case 'stop-chat': {
      const threadId = await requireChiefThreadId(client, teamId, flags);
      const res = await requestTaskApi<Record<string, unknown>>(
        client,
        'POST',
        `/api/teams/${encodeURIComponent(teamId)}/chief/threads/${encodeURIComponent(threadId)}/stop`,
        {},
      );
      if (json) {
        io.writeOut(`${JSON.stringify({ ok: true, threadId, ...res })}\n`);
      } else {
        io.writeOut(`Stopped coordinator thread ${threadId}\n`);
      }
      return TASK_CLI_EXIT.done;
    }
    case 'steer': {
      const messageId = positional[0];
      if (!messageId) {
        throw new TaskCliError(
          'Message ID is required.',
          TASK_CLI_EXIT.usage,
          'MISSING_MESSAGE_ID',
        );
      }
      const threadId = await requireChiefThreadId(client, teamId, flags);
      const result = await requestTaskApi<unknown>(
        client,
        'POST',
        `/api/teams/${encodeURIComponent(teamId)}/chief/threads/${encodeURIComponent(threadId)}/messages/${encodeURIComponent(messageId)}/steer`,
        {},
      );
      if (json) {
        io.writeOut(`${JSON.stringify({ ok: true, threadId, messageId, result })}\n`);
      } else {
        io.writeOut(`Steered message ${messageId} on thread ${threadId}\n`);
      }
      return TASK_CLI_EXIT.done;
    }
    case 'memory': {
      const action = positional[0];
      if (action === 'ls') {
        const projectFilter = flagStr(flags, '--project');
        const raw = await requestTaskApi<
          MemoryRecordSummary[] | { memories?: MemoryRecordSummary[] }
        >(client, 'GET', `/api/teams/${encodeURIComponent(teamId)}/memories`);
        const all = Array.isArray(raw) ? raw : (raw.memories ?? []);
        const memories =
          projectFilter !== undefined
            ? all.filter((item) => item.projectId === projectFilter)
            : all;
        if (json) {
          io.writeOut(`${JSON.stringify({ ok: true, memories })}\n`);
        } else if (memories.length === 0) {
          io.writeOut('No memories found.\n');
        } else {
          const lines = memories.map(
            (m) => `${m.id}\t${m.projectId ?? 'team'}\t${m.layer ?? ''}\t${m.title ?? ''}`,
          );
          io.writeOut(`${lines.join('\n')}\n`);
        }
        return TASK_CLI_EXIT.done;
      }
      if (action === 'compaction') {
        const compactionId = positional[1];
        if (!compactionId) {
          throw new TaskCliError(
            'Compaction ID is required.',
            TASK_CLI_EXIT.usage,
            'MISSING_COMPACTION_ID',
          );
        }
        const threadId = await requireChiefThreadId(client, teamId, flags);
        const compaction = await requestTaskApi<unknown>(
          client,
          'GET',
          `/api/teams/${encodeURIComponent(teamId)}/chief/threads/${encodeURIComponent(threadId)}/compactions/${encodeURIComponent(compactionId)}`,
        );
        if (json) {
          io.writeOut(`${JSON.stringify({ ok: true, threadId, compactionId, compaction })}\n`);
        } else {
          const summary =
            compaction && typeof compaction === 'object' && 'summary' in compaction
              ? String((compaction as { summary?: unknown }).summary ?? '')
              : JSON.stringify(compaction);
          io.writeOut(`${summary}\n`);
        }
        return TASK_CLI_EXIT.done;
      }
      throw new TaskCliError(
        'Memory subcommand must be "ls" or "compaction".',
        TASK_CLI_EXIT.usage,
        'INVALID_SUBCOMMAND',
      );
    }
  }
}
