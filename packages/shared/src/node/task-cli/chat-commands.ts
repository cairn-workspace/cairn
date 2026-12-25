import { randomUUID } from 'node:crypto';
import { flagBool, flagStr, parsePositiveInt } from './args.js';
import { requestTaskApi, type TaskCliClientOptions } from './client.js';
import { TASK_CLI_EXIT, TaskCliError } from './errors.js';
import {
  extractCardMetadata,
  type PendingCardEntry,
  parsePendingCardContent,
} from './questions-commands.js';
import {
  type ChiefThreadSummary,
  contentToText,
  formatMessageLine,
  type MessageSummary,
  type MessagesResponse,
  readStreamText,
  resolveDefaultTeamId,
  type TaskCliIo,
} from './shared-types.js';

export type ChatSubcommand = 'chat' | 'history' | 'stop-chat' | 'steer';

interface ChiefThreadView extends ChiefThreadSummary {
  readonly activeRun?: unknown | null;
}

interface ChiefSendResponse {
  readonly thread?: ChiefThreadView;
  readonly message?: MessageSummary;
}

interface ChiefStopResponse {
  readonly delegated?: boolean;
  readonly stopped?: boolean;
  readonly [key: string]: unknown;
}

interface ChiefSteerResponse {
  readonly steered?: boolean;
  readonly [key: string]: unknown;
}

const DEFAULT_HISTORY_LIMIT = 50;
const DEFAULT_CHAT_POLL_MS = 250;
const DEFAULT_CHAT_TIMEOUT_MS = 600_000;

export function readTargetThreadOrProject(flags: ReadonlyMap<string, string | true>): {
  threadId?: string;
  projectId?: string;
} {
  const threadId = flagStr(flags, '--thread')?.trim();
  const projectId = flagStr(flags, '--project')?.trim();
  if (threadId !== undefined && projectId !== undefined) {
    throw new TaskCliError(
      'Cannot specify both --thread and --project.',
      TASK_CLI_EXIT.usage,
      'INVALID_OPTION',
    );
  }
  if (threadId !== undefined && threadId.length === 0) {
    throw new TaskCliError('--thread must be non-empty.', TASK_CLI_EXIT.usage, 'INVALID_OPTION');
  }
  if (projectId !== undefined && projectId.length === 0) {
    throw new TaskCliError('--project must be non-empty.', TASK_CLI_EXIT.usage, 'INVALID_OPTION');
  }
  return {
    ...(threadId !== undefined ? { threadId } : {}),
    ...(projectId !== undefined ? { projectId } : {}),
  };
}

export async function findCoordinatorThreadId(
  client: TaskCliClientOptions,
  teamId: string,
  target: { readonly threadId?: string; readonly projectId?: string },
): Promise<string | null> {
  if (target.threadId !== undefined) return target.threadId;
  const threads = await requestTaskApi<ChiefThreadSummary[]>(
    client,
    'GET',
    `/api/teams/${encodeURIComponent(teamId)}/chief/threads`,
  );
  if (target.projectId !== undefined) {
    const projectThreads = threads
      .filter((thread) => thread.projectId === target.projectId)
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    return projectThreads[0]?.id ?? null;
  }
  const mainThread =
    threads.find((thread) => thread.projectId == null) ??
    [...threads].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0];
  return mainThread?.id ?? null;
}

export async function requireCoordinatorThreadId(
  client: TaskCliClientOptions,
  teamId: string,
  target: { readonly threadId?: string; readonly projectId?: string },
): Promise<string> {
  const threadId = await findCoordinatorThreadId(client, teamId, target);
  if (threadId === null) {
    const detail =
      target.projectId !== undefined ? `for project ${target.projectId}` : 'for this team';
    throw new TaskCliError(
      `No coordinator thread found ${detail}.`,
      TASK_CLI_EXIT.failed,
      'THREAD_NOT_FOUND',
    );
  }
  return threadId;
}

function collectTurnOutputs(
  messages: readonly MessageSummary[],
  threadId: string,
  sentMessageId: string | null,
  sentAt: number,
): {
  readonly assistantMessages: MessageSummary[];
  readonly output: string;
  readonly pendingQuestions: PendingCardEntry[];
} {
  const sentIndex =
    sentMessageId !== null ? messages.findIndex((msg) => msg.id === sentMessageId) : -1;
  const trailing =
    sentIndex >= 0
      ? messages.slice(sentIndex + 1)
      : messages.filter((msg) => msg.id !== sentMessageId && (msg.createdAt ?? 0) >= sentAt);

  const assistantMessages: MessageSummary[] = [];
  const pendingQuestions: PendingCardEntry[] = [];
  for (const msg of trailing) {
    const card = parsePendingCardContent(msg.content);
    if (card !== null) {
      const meta = extractCardMetadata(card);
      pendingQuestions.push({
        requestId: card.requestId,
        threadId,
        kind: meta.kind,
        status: 'pending',
        questions: card.questions,
        askedFor: card.askedFor ?? [],
        taskId: card.forwardedFrom?.todoId ?? null,
        sessionId: meta.sessionId,
        proposalId: meta.proposalId,
        createdAt: typeof msg.createdAt === 'number' ? msg.createdAt : null,
      });
      continue;
    }
    if (msg.role === 'assistant') {
      assistantMessages.push(msg);
    }
  }
  const output = assistantMessages
    .map((msg) => contentToText(msg.content).trim())
    .filter((text) => text.length > 0)
    .join('\n\n');
  return { assistantMessages, output, pendingQuestions };
}

async function waitForCoordinatorTurn(
  client: TaskCliClientOptions,
  teamId: string,
  threadId: string,
  timeoutMs: number,
  pollMs: number,
): Promise<ChiefThreadView> {
  const deadline = Date.now() + timeoutMs;
  let view = await requestTaskApi<ChiefThreadView>(
    client,
    'GET',
    `/api/teams/${encodeURIComponent(teamId)}/chief/threads/${encodeURIComponent(threadId)}`,
  );
  while (view.activeRun != null) {
    if (Date.now() >= deadline) {
      throw new TaskCliError(
        `Timed out waiting for coordinator thread ${threadId}.`,
        TASK_CLI_EXIT.timeout,
        'WAIT_TIMEOUT',
        { threadId, activeRun: view.activeRun },
      );
    }
    await new Promise((r) => setTimeout(r, pollMs));
    view = await requestTaskApi<ChiefThreadView>(
      client,
      'GET',
      `/api/teams/${encodeURIComponent(teamId)}/chief/threads/${encodeURIComponent(threadId)}`,
    );
  }
  return view;
}

export async function executeChatSubcommand(
  subcommand: ChatSubcommand,
  positional: readonly string[],
  flags: ReadonlyMap<string, string | true>,
  json: boolean,
  client: TaskCliClientOptions,
  io: TaskCliIo,
): Promise<number> {
  const target = readTargetThreadOrProject(flags);

  switch (subcommand) {
    case 'chat': {
      const waitFlag = flagBool(flags, '--wait');
      const noWaitFlag = flagBool(flags, '--no-wait');
      if (waitFlag && noWaitFlag) {
        throw new TaskCliError(
          'Cannot specify both --wait and --no-wait.',
          TASK_CLI_EXIT.usage,
          'INVALID_OPTION',
        );
      }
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
      const clientMessageId = `cli-${randomUUID()}`;
      let res: ChiefSendResponse;
      if (target.projectId !== undefined) {
        const channel = await requestTaskApi<ChiefThreadSummary>(
          client,
          'POST',
          `/api/teams/${encodeURIComponent(teamId)}/chief/channels/${encodeURIComponent(target.projectId)}`,
          {},
        );
        res = await requestTaskApi<ChiefSendResponse>(
          client,
          'POST',
          `/api/conversations/${encodeURIComponent(channel.id)}/messages`,
          {
            content,
            clientMessageId,
            projectId: target.projectId,
          },
        );
      } else if (target.threadId !== undefined) {
        res = await requestTaskApi<ChiefSendResponse>(
          client,
          'POST',
          `/api/conversations/${encodeURIComponent(target.threadId)}/messages`,
          {
            content,
            clientMessageId,
          },
        );
      } else {
        res = await requestTaskApi<ChiefSendResponse>(
          client,
          'POST',
          `/api/teams/${encodeURIComponent(teamId)}/chief/threads`,
          {
            content,
            clientMessageId,
          },
        );
      }
      const threadId = res.thread?.id ?? target.threadId ?? null;
      if (!waitFlag || noWaitFlag) {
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
      if (threadId === null) {
        throw new TaskCliError(
          'Server did not return a coordinator thread ID to wait on.',
          TASK_CLI_EXIT.failed,
          'MISSING_THREAD_ID',
        );
      }
      const pollMs =
        parsePositiveInt(flagStr(flags, '--poll-ms'), '--poll-ms') ?? DEFAULT_CHAT_POLL_MS;
      const timeoutMs =
        parsePositiveInt(flagStr(flags, '--timeout'), '--timeout') ?? DEFAULT_CHAT_TIMEOUT_MS;
      const latestThread = await waitForCoordinatorTurn(
        client,
        teamId,
        threadId,
        timeoutMs,
        pollMs,
      );
      const page = await requestTaskApi<MessagesResponse>(
        client,
        'GET',
        `/api/conversations/${encodeURIComponent(threadId)}/messages?limit=100`,
      );
      const { assistantMessages, output, pendingQuestions } = collectTurnOutputs(
        page.messages,
        threadId,
        res.message?.id ?? null,
        res.message?.createdAt ?? 0,
      );
      if (json) {
        io.writeOut(
          `${JSON.stringify({
            ok: true,
            threadId,
            thread: latestThread,
            message: res.message ?? null,
            activeRun: latestThread.activeRun ?? null,
            assistantMessages,
            output,
            pendingQuestions,
          })}\n`,
        );
      } else {
        if (output.length > 0) io.writeOut(`${output}\n`);
        for (const card of pendingQuestions) {
          const prompt = card.questions[0]?.question ?? card.questions[0]?.header ?? '';
          io.writeOut(`[${card.kind}] ${card.requestId}: ${prompt}\n`);
        }
        if (output.length === 0 && pendingQuestions.length === 0) {
          io.writeOut(`Coordinator turn completed on thread ${threadId}\n`);
        }
      }
      return TASK_CLI_EXIT.done;
    }
    case 'history': {
      const limit = parsePositiveInt(flagStr(flags, '--limit'), '--limit') ?? DEFAULT_HISTORY_LIMIT;
      const teamId = await resolveDefaultTeamId(client);
      const threadId = await findCoordinatorThreadId(client, teamId, target);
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
      if (positional.length > 0) {
        throw new TaskCliError(
          'Do not pass a task ID with --chat.',
          TASK_CLI_EXIT.usage,
          'INVALID_OPTION',
        );
      }
      const teamId = await resolveDefaultTeamId(client);
      const threadId = await requireCoordinatorThreadId(client, teamId, target);
      const res = await requestTaskApi<ChiefStopResponse>(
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
      const teamId = await resolveDefaultTeamId(client);
      const threadId = await requireCoordinatorThreadId(client, teamId, target);
      const res = await requestTaskApi<ChiefSteerResponse>(
        client,
        'POST',
        `/api/teams/${encodeURIComponent(teamId)}/chief/threads/${encodeURIComponent(threadId)}/messages/${encodeURIComponent(messageId)}/steer`,
        {},
      );
      if (json) {
        io.writeOut(`${JSON.stringify({ ok: true, threadId, messageId, ...res })}\n`);
      } else {
        io.writeOut(
          `Steered message ${messageId} on thread ${threadId} (steered=${Boolean(res.steered)})\n`,
        );
      }
      return TASK_CLI_EXIT.done;
    }
  }
}
