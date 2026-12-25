import { OAR_QUESTION_SESSION_PREFIX, OAR_SESSION_PREFIX } from '../../protocol/markers.js';
import { ACTION_PROPOSAL_CARD_MARKER } from '../../protocol/prompt-protocol-markers.js';
import { ASK_USER_QUESTION_KIND } from '../../records/message.js';
import { flagStr } from './args.js';
import { requestTaskApi, type TaskCliClientOptions } from './client.js';
import { TASK_CLI_EXIT, TaskCliError } from './errors.js';
import {
  type ChiefThreadSummary,
  conversationIdOf,
  type MessagesResponse,
  readStreamText,
  resolveDefaultTeamId,
  type TaskCliIo,
  type TodoSummary,
} from './shared-types.js';

export type QuestionsSubcommand = 'questions' | 'answer' | 'approve' | 'decline';

interface QuestionOption {
  readonly label: string;
  readonly description?: string;
  readonly decision?: 'allow-once' | 'always' | 'refuse';
}

interface QuestionItem {
  readonly header: string;
  readonly question: string;
  readonly options: readonly QuestionOption[];
  readonly multiSelect?: boolean;
}

interface QuestionCardContent {
  readonly kind: string;
  readonly requestId: string;
  readonly status: string;
  readonly questions: readonly QuestionItem[];
  readonly askedFor?: readonly string[];
  readonly forwardedFrom?: {
    readonly todoId: string;
    readonly buildId: string;
    readonly requestId: string;
  };
}

export interface PendingCardEntry {
  readonly requestId: string;
  readonly threadId: string;
  readonly kind: 'approval' | 'question';
  readonly status: 'pending';
  readonly questions: readonly QuestionItem[];
  readonly askedFor: readonly string[];
  readonly taskId: string | null;
  readonly sessionId: string | null;
  readonly proposalId: string | null;
  readonly createdAt: number | null;
}

export function parseCardContent(raw: unknown): QuestionCardContent | null {
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed.startsWith('{')) return null;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const record = obj as Record<string, unknown>;
  if (record.kind !== ASK_USER_QUESTION_KIND) return null;
  if (record.status !== 'pending') return null;
  if (typeof record.requestId !== 'string' || !Array.isArray(record.questions)) return null;
  return obj as QuestionCardContent;
}

function extractCardMetadata(card: QuestionCardContent): {
  kind: 'approval' | 'question';
  sessionId: string | null;
  proposalId: string | null;
} {
  const askedFor = card.askedFor ?? [];
  let isApproval = false;
  let sessionId: string | null = card.forwardedFrom?.buildId ?? null;
  let proposalId: string | null = null;
  for (const marker of askedFor) {
    if (marker.startsWith(ACTION_PROPOSAL_CARD_MARKER)) {
      isApproval = true;
      proposalId = marker.slice(ACTION_PROPOSAL_CARD_MARKER.length);
    } else if (marker.startsWith(OAR_QUESTION_SESSION_PREFIX)) {
      sessionId = marker.slice(OAR_QUESTION_SESSION_PREFIX.length);
    } else if (marker.startsWith(OAR_SESSION_PREFIX)) {
      isApproval = true;
      sessionId = marker.slice(OAR_SESSION_PREFIX.length);
    }
  }
  if (!isApproval) {
    isApproval =
      card.questions[0]?.options.some(
        (opt) => opt.decision === 'allow-once' || opt.decision === 'refuse',
      ) ?? false;
  }
  return { kind: isApproval ? 'approval' : 'question', sessionId, proposalId };
}

export function extractPendingCardsFromMessages(
  threadId: string,
  messages: readonly { content?: unknown; createdAt?: number }[],
): PendingCardEntry[] {
  const entries: PendingCardEntry[] = [];
  for (const msg of messages) {
    const card = parseCardContent(msg.content);
    if (card === null) continue;
    const meta = extractCardMetadata(card);
    entries.push({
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
  }
  return entries;
}

async function listPendingCards(
  client: TaskCliClientOptions,
  teamId: string,
  taskFilter?: string,
): Promise<PendingCardEntry[]> {
  let targetSessionId: string | null = null;
  if (taskFilter !== undefined) {
    const todo = await requestTaskApi<TodoSummary>(
      client,
      'GET',
      `/api/todos/${encodeURIComponent(taskFilter)}`,
    );
    targetSessionId = conversationIdOf(todo);
  }
  const threads = await requestTaskApi<ChiefThreadSummary[]>(
    client,
    'GET',
    `/api/teams/${encodeURIComponent(teamId)}/chief/threads`,
  );
  const entries: PendingCardEntry[] = [];
  for (const thread of threads) {
    const page = await requestTaskApi<MessagesResponse>(
      client,
      'GET',
      `/api/conversations/${encodeURIComponent(thread.id)}/messages?limit=200`,
    );
    for (const entry of extractPendingCardsFromMessages(thread.id, page.messages)) {
      if (taskFilter !== undefined) {
        const matchesTask =
          entry.taskId === taskFilter ||
          (targetSessionId !== null && entry.sessionId === targetSessionId);
        if (!matchesTask) continue;
      }
      entries.push(entry);
    }
  }
  return entries;
}

async function findPendingCard(
  client: TaskCliClientOptions,
  teamId: string,
  requestId: string,
): Promise<PendingCardEntry> {
  const entries = await listPendingCards(client, teamId);
  const found = entries.find((entry) => entry.requestId === requestId);
  if (found === undefined) {
    throw new TaskCliError(
      `Pending question or approval ${requestId} was not found.`,
      TASK_CLI_EXIT.failed,
      'QUESTION_NOT_FOUND',
    );
  }
  return found;
}

function pickApprovalChoice(card: PendingCardEntry, decision: 'allow-once' | 'refuse'): string {
  const options = card.questions[0]?.options ?? [];
  const exact = options.find((opt) => opt.decision === decision);
  if (exact !== undefined) return exact.label;
  return decision === 'allow-once' ? 'Approve' : 'Decline';
}

export async function executeQuestionsSubcommand(
  subcommand: QuestionsSubcommand,
  positional: readonly string[],
  flags: ReadonlyMap<string, string | true>,
  json: boolean,
  client: TaskCliClientOptions,
  io: TaskCliIo,
): Promise<number> {
  const teamId = await resolveDefaultTeamId(client);

  switch (subcommand) {
    case 'questions': {
      const taskFilter = flagStr(flags, '--task');
      const questions = await listPendingCards(client, teamId, taskFilter);
      if (json) {
        io.writeOut(`${JSON.stringify({ ok: true, questions })}\n`);
      } else if (questions.length === 0) {
        io.writeOut('No pending questions or approvals.\n');
      } else {
        const lines = questions.map((item) => {
          const prompt = item.questions[0]?.question ?? item.questions[0]?.header ?? '';
          const tag = item.taskId ?? item.sessionId ?? item.threadId;
          return `${item.requestId}\t${item.kind}\t${tag}\t${prompt}`;
        });
        io.writeOut(`${lines.join('\n')}\n`);
      }
      return TASK_CLI_EXIT.done;
    }
    case 'answer': {
      const [requestId, ...rest] = positional;
      if (!requestId) {
        throw new TaskCliError(
          'Request ID is required.',
          TASK_CLI_EXIT.usage,
          'MISSING_REQUEST_ID',
        );
      }
      const wantsDash = rest.includes('-');
      const inlineText = rest
        .filter((part) => part !== '-')
        .join(' ')
        .trim();
      const stdinText =
        io.stdin !== undefined && (wantsDash || (!inlineText && io.stdinIsTty === false))
          ? (await readStreamText(io.stdin)).trim()
          : '';
      const answerText = [inlineText, stdinText].filter((s) => s.length > 0).join('\n\n');
      if (!answerText) {
        throw new TaskCliError('Answer text is required.', TASK_CLI_EXIT.usage, 'MISSING_ANSWER');
      }
      const card = await findPendingCard(client, teamId, requestId);
      const firstQuestion = card.questions[0];
      if (firstQuestion === undefined) {
        throw new TaskCliError(
          `Question ${requestId} has no prompt entries.`,
          TASK_CLI_EXIT.failed,
          'INVALID_CARD',
        );
      }
      const answerPayload =
        firstQuestion.options.length > 0
          ? { header: firstQuestion.header, choices: [answerText] }
          : { header: firstQuestion.header, text: answerText };
      const result = await requestTaskApi<unknown>(
        client,
        'POST',
        `/api/teams/${encodeURIComponent(teamId)}/chief/threads/${encodeURIComponent(card.threadId)}/questions/${encodeURIComponent(requestId)}/answer`,
        { answers: [answerPayload] },
      );
      if (json) {
        io.writeOut(
          `${JSON.stringify({ ok: true, requestId, threadId: card.threadId, result })}\n`,
        );
      } else {
        io.writeOut(`Answered ${requestId}\n`);
      }
      return TASK_CLI_EXIT.done;
    }
    case 'approve':
    case 'decline': {
      const requestId = positional[0];
      if (!requestId) {
        throw new TaskCliError(
          'Request ID is required.',
          TASK_CLI_EXIT.usage,
          'MISSING_REQUEST_ID',
        );
      }
      const card = await findPendingCard(client, teamId, requestId);
      const basePath = `/api/teams/${encodeURIComponent(teamId)}/chief/threads/${encodeURIComponent(card.threadId)}/questions/${encodeURIComponent(requestId)}`;
      if (subcommand === 'decline' && card.kind !== 'approval') {
        const result = await requestTaskApi<unknown>(client, 'POST', `${basePath}/cancel`);
        if (json) {
          io.writeOut(
            `${JSON.stringify({ ok: true, requestId, threadId: card.threadId, cancelled: true, result })}\n`,
          );
        } else {
          io.writeOut(`Declined ${requestId}\n`);
        }
        return TASK_CLI_EXIT.done;
      }
      const firstQuestion = card.questions[0];
      const decision = subcommand === 'approve' ? 'allow-once' : 'refuse';
      const chosenLabel = pickApprovalChoice(card, decision);
      const result = await requestTaskApi<unknown>(client, 'POST', `${basePath}/answer`, {
        answers: [{ header: firstQuestion?.header ?? 'Approval', choices: [chosenLabel] }],
      });
      if (json) {
        io.writeOut(
          `${JSON.stringify({
            ok: true,
            requestId,
            threadId: card.threadId,
            decision,
            choice: chosenLabel,
            result,
          })}\n`,
        );
      } else {
        io.writeOut(
          `${subcommand === 'approve' ? 'Approved' : 'Declined'} ${requestId} (${chosenLabel})\n`,
        );
      }
      return TASK_CLI_EXIT.done;
    }
  }
}
