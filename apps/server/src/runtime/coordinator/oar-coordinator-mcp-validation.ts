import type { CredentialFreeMcpServerSpec } from '@cairn/oar-runtime';
import {
  ASK_USER_TOOL_INPUT_SCHEMA,
  askUserAnswersText,
  containsAttachmentToken,
  type GitIdentity,
  imPlatformOfTranscriptRow,
  parseAttachmentTokenLines,
  renderForwardedSteerText,
  type SecretBox,
  type TaskRequest,
  type TaskSegment,
  type UserRecord,
} from '@cairn/shared';
import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { Db } from '../../db/client.js';
import {
  chiefMessage,
  chiefThread,
  coordinatorInput,
  project,
  todo,
  user,
} from '../../db/schema.js';
import type { VapidKeys } from '../../integrations/notifications/push.js';
import { HttpError } from '../../lib/errors.js';
import { coordinatorMachineNames } from '../../machines/machine-display.js';
import type { MachineWakeHub } from '../../machines/machine-wake-hub.js';
import { attachmentIdsInUserText } from '../../runtime/conversations/attachment-authorization.js';
import type { DispatchOrigin } from '../../runtime/oar/dispatch-request-lineage.js';
import { oarQuestionOwnerAnswerTexts } from '../../runtime/oar/oar-control-plane-hooks.js';
import type { OarStreamStore } from '../../runtime/oar/oar-stream-store.js';
import type { OarWorkerDispatchDeps } from '../../runtime/oar/oar-worker-dispatch.js';
import { quotaWaitDispatchPorts } from '../../runtime/oar/oar-worker-dispatch-context.js';
import { turnProvenance } from '../../runtime/oar/turn-provenance.js';
import type { ConversationStreamHub, TeamStreamHub } from '../../system/events.js';
import {
  isOwnerChiefMessageRow,
  isThreadAuthorizedAttachment,
  ownerAuthorizedAttachmentIdsInText,
} from './coordinator-attachment-tool.js';
import { liveCoordinatorInputs } from './coordinator-inputs.js';
import { askQuestionContentOf } from './coordinator-question-store.js';
import { ownerSaidText } from './owner-messages.js';

export interface MemorySearchInput {
  readonly teamId: string;
  readonly action?: 'search' | 'read' | 'list' | 'versions';
  readonly query?: string;
  readonly path?: string;
  readonly cursor?: string;
  readonly projectId?: string | null;
  readonly limit?: number;
}

export interface MemoryWriteInput {
  readonly teamId: string;
  readonly action: 'create' | 'update' | 'delete' | 'write' | 'append' | 'patch';
  readonly path?: string;
  readonly title?: string;
  readonly content?: string;
  readonly oldText?: string;
  readonly newText?: string;
  readonly projectId?: string | null;

  readonly baseVersion?: string;
}

export interface AutomationsInput {
  readonly teamId: string;
  readonly action: 'list' | 'create' | 'update' | 'pause' | 'resume' | 'delete';
  readonly id?: string;
  readonly name?: string;
  readonly cron?: string;
  readonly prompt?: string;
  readonly topic?: string;
  readonly runAt?: number;
  readonly precheck?: string;
  readonly enabled?: boolean;
}

export interface CoordinatorMcpToolEvent {
  readonly name: string;
  readonly arguments: Record<string, unknown>;
  readonly result: unknown;
  readonly isError: boolean;
}

export type MemorySearchHandler = (input: MemorySearchInput) => Promise<unknown> | unknown;
export type MemoryWriteHandler = (input: MemoryWriteInput) => Promise<unknown> | unknown;
export type AutomationsHandler = (input: AutomationsInput) => Promise<unknown> | unknown;

export interface CoordinatorMcpDeps {
  readonly db: Db;
  readonly store: OarStreamStore;
  readonly machineHub: Pick<
    MachineWakeHub,
    'connectionId' | 'isConnected' | 'onDisconnect' | 'sendToMachine'
  >;
  readonly secretBox: SecretBox;
  readonly githubAppIdentity?: GitIdentity | null | undefined;
  readonly convHub?: ConversationStreamHub;
  readonly hub?: TeamStreamHub;
  readonly user?: UserRecord;
  readonly dataDir?: string;
  readonly homeDir?: string;
  readonly skillsDir?: string;
  readonly agentId?: string;
  readonly teamId: string;
  readonly sessionId: string;
  readonly threadId?: string | null;
  readonly projectId?: string | null;
  readonly attachmentsDir: string;
  readonly reposDir?: string;
  readonly logger?: Pick<Logger, 'warn'>;

  readonly memorySearch?: MemorySearchHandler;
  readonly memoryWrite?: MemoryWriteHandler;
  readonly automations?: AutomationsHandler;

  readonly externalMcpServers?: readonly CredentialFreeMcpServerSpec[];

  readonly turnPrompt?: () => string | null;
  readonly turnOwnerMessageIds?: () => readonly string[];
  readonly turnId?: () => string | null;
  readonly turnProjectId?: () => string | null | undefined;
  readonly turnAbortSignal?: () => AbortSignal | undefined;
  readonly refineTaskTitle?: (
    requestText: string,
    options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
  ) => Promise<string | null>;
  readonly runtimeBinding?: () => {
    readonly runtime?: string | undefined;
    readonly model?: string | undefined;
    readonly accountId?: string | undefined;
    readonly machineId?: string | undefined;
  };
  readonly askUserParkMs?: number;
  readonly vapidKeys?: VapidKeys | null;
  readonly webSearchFetch?: typeof fetch;
  readonly onMcpToolCall?: (event: CoordinatorMcpToolEvent) => void;
}

export function str(raw: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const value = raw[key];
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

export function num(raw: Readonly<Record<string, unknown>>, key: string): number | undefined {
  const value = raw[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function bool(raw: Readonly<Record<string, unknown>>, key: string): boolean | undefined {
  const value = raw[key];
  return typeof value === 'boolean' ? value : undefined;
}

export const COORDINATOR_ASK_USER_INPUT_SCHEMA = {
  ...ASK_USER_TOOL_INPUT_SCHEMA,
  properties: {
    ...ASK_USER_TOOL_INPUT_SCHEMA.properties,
    mergeSessionId: {
      type: 'string',
      minLength: 1,
      description: 'workerSessionId of the finished task this question asks to merge.',
    },
    targetSessionId: {
      type: 'string',
      minLength: 1,
      description:
        'workerSessionId of a needs_input task that has no open Worker card yet; binds the card to that task so the answer routes directly to the Worker.',
    },
  },
} as const;

export const TASK_ID_PARAM_DESCRIPTION =
  "Task ID (taskId), from list_tasks or a (todo:<id>) link; give it instead of sessionId to target the task's latest Worker session.";

export function sessionOrTodo(raw: Readonly<Record<string, unknown>>): {
  sessionId?: string;
  todoId?: string;
} {
  const sessionId = str(raw, 'sessionId');
  const todoId = str(raw, 'taskId');
  return {
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(todoId !== undefined ? { todoId } : {}),
  };
}

export const FALLBACK_COORDINATOR_USER: UserRecord = {
  id: 'system',
  displayName: 'Coordinator',
  avatarUrl: null,
  locale: null,
};

export function resolveCoordinatorUser(deps: Pick<CoordinatorMcpDeps, 'db' | 'user'>): UserRecord {
  return deps.user ?? deps.db.select().from(user).limit(1).get() ?? FALLBACK_COORDINATOR_USER;
}

export function findTeamProjectByIdOrName(db: Db, teamId: string, requested: string) {
  const trimmed = requested.trim();
  if (trimmed === '') return undefined;
  const byId = db
    .select()
    .from(project)
    .where(and(eq(project.id, trimmed), eq(project.teamId, teamId), isNull(project.archivedAt)))
    .get();
  if (byId) return byId;
  const lower = trimmed.toLowerCase();
  const rows = db
    .select()
    .from(project)
    .where(and(eq(project.teamId, teamId), isNull(project.archivedAt)))
    .orderBy(asc(project.id))
    .all();
  return rows.find((row) => row.name.trim().toLowerCase() === lower);
}

export function extractChiefMessageText(content: unknown, fallback: string): string {
  if (typeof content === 'string') {
    return content.trim().length > 0 ? content : fallback;
  }
  if (Array.isArray(content)) {
    const joined = content
      .flatMap((part) =>
        part !== null &&
        typeof part === 'object' &&
        'text' in part &&
        typeof (part as { text?: unknown }).text === 'string'
          ? [(part as { text: string }).text]
          : [],
      )
      .join('\n')
      .trim();
    return joined.length > 0 ? joined : fallback;
  }
  if (
    content !== null &&
    typeof content === 'object' &&
    'text' in content &&
    typeof (content as { text?: unknown }).text === 'string'
  ) {
    const text = (content as { text: string }).text;
    return text.trim().length > 0 ? text : fallback;
  }
  return fallback;
}

export function resolveDispatchTodoOrigin(
  deps: CoordinatorMcpDeps,
  fallbackText: string,
): DispatchOrigin {
  const threadId = deps.threadId;
  if (!threadId) return { turnOrigin: 'typed' };

  let ownerMessageIds: string[];
  if (deps.turnOwnerMessageIds !== undefined) {
    ownerMessageIds = [...deps.turnOwnerMessageIds()];
    if (ownerMessageIds.length === 0) {
      return { turnOrigin: 'typed' };
    }
  } else {
    const pickLatest = <
      T extends {
        readonly ownerMessageIds: readonly string[];
        readonly createdAt: number;
      },
    >(
      items: readonly T[],
    ): T | undefined => {
      let best: T | undefined;
      for (const item of items) {
        if (!best || item.createdAt >= best.createdAt) {
          best = item;
        }
      }
      return best;
    };

    const live = liveCoordinatorInputs(deps.db, threadId);
    let matchedInput:
      | {
          readonly ownerMessageIds: readonly string[];
          readonly createdAt: number;
        }
      | undefined;

    if (live.length > 0) {
      const hasActive = live.some((entry) => entry.active);
      const activeWithOwner = live
        .filter((entry) => entry.active && entry.input.ownerMessageIds.length > 0)
        .map((entry) => entry.input);
      matchedInput = hasActive
        ? pickLatest(activeWithOwner)
        : pickLatest(
            live
              .filter((entry) => entry.input.ownerMessageIds.length > 0)
              .map((entry) => entry.input),
          );
    } else {
      const rows = deps.db
        .select({
          ownerMessageIds: coordinatorInput.ownerMessageIds,
          content: coordinatorInput.content,
          createdAt: coordinatorInput.createdAt,
          state: coordinatorInput.state,
        })
        .from(coordinatorInput)
        .where(eq(coordinatorInput.threadId, threadId))
        .all();
      matchedInput = pickLatest(
        rows.filter(
          (row) =>
            (row.state === 'pending' || row.state === 'consumed') &&
            row.ownerMessageIds.length > 0 &&
            (turnProvenance(row.content)?.startsWith('im:') ?? false),
        ),
      );
    }

    if (!matchedInput || matchedInput.ownerMessageIds.length === 0) {
      return { turnOrigin: 'typed' };
    }

    ownerMessageIds = [...matchedInput.ownerMessageIds];
  }
  const transcriptRows = deps.db
    .select({
      id: chiefMessage.id,
      content: chiefMessage.content,
      createdAt: chiefMessage.createdAt,
    })
    .from(chiefMessage)
    .where(inArray(chiefMessage.id, ownerMessageIds))
    .all();
  const transcriptById = new Map(transcriptRows.map((row) => [row.id, row]));

  const segments = ownerMessageIds.flatMap((messageId): TaskSegment[] => {
    const row = transcriptById.get(messageId);
    const card = askQuestionContentOf(row?.content);
    if (card === null) {
      return [
        {
          author: 'owner',
          sourceRef: null,
          text: extractChiefMessageText(row?.content, fallbackText),
          source: { kind: 'chat', threadId, messageId, span: 'whole' },
        },
      ];
    }
    if (card.status !== 'answered' || card.answers === null) return [];
    return [
      {
        author: 'owner',
        sourceRef: null,
        text: askUserAnswersText(card, card.answers),
        source: { kind: 'answer', threadId, requestId: messageId, span: 'whole' },
        context: {
          messages: [
            {
              threadId,
              messageId,
              role: 'assistant',
              text: card.questions
                .map((question) => `${question.header}: ${question.question}`)
                .join('\n'),
            },
          ],
          incomplete: false,
        },
      },
    ];
  });
  if (segments.length === 0) return { turnOrigin: 'typed' };

  const request: TaskRequest = {
    segments,
    siblings: [],
    difficulty: null,
    titleSource: 'coordinator',
    titleSourceRef: null,
  };

  const isImOrigin = ownerMessageIds.every((id) => imPlatformOfTranscriptRow(id) !== null);
  return {
    turnOrigin: isImOrigin ? 'woken' : 'typed',
    request,
  };
}

export function currentTurnOwnerMessageIds(
  deps: CoordinatorMcpDeps,
  threadId: string,
): readonly string[] {
  if (deps.turnOwnerMessageIds !== undefined) {
    return deps.turnOwnerMessageIds();
  }
  const live = liveCoordinatorInputs(deps.db, threadId);
  if (live.length === 0) return [];
  const activeEntries = live.filter((entry) => entry.active);
  if (activeEntries.length > 0) {
    const ids = new Set<string>();
    for (const entry of activeEntries) {
      for (const id of entry.input.ownerMessageIds) ids.add(id);
    }
    return [...ids];
  }
  let best: (typeof live)[number]['input'] | undefined;
  for (const entry of live) {
    if (entry.input.ownerMessageIds.length === 0) continue;
    if (!best || entry.input.createdAt >= best.createdAt) best = entry.input;
  }
  return best?.ownerMessageIds ?? [];
}

export function attachmentTokenByIdInOwnerText(text: string, teamId: string): Map<string, string> {
  const tokens = new Map<string, string>();
  const prefix = `${teamId}/`;
  for (const ref of parseAttachmentTokenLines(text)) {
    if (!ref.key.startsWith(prefix) || ref.attachmentId === '' || tokens.has(ref.attachmentId)) {
      continue;
    }
    tokens.set(ref.attachmentId, ref.line.trim());
  }
  const inlineMarkdownRe =
    /!?\[[^\]\n]*\]\(attachment:([A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+(?:\.[A-Za-z0-9]{1,10})?)?)\)/g;
  for (const match of text.matchAll(inlineMarkdownRe)) {
    const raw = match[1];
    if (!raw) continue;
    const ids = attachmentIdsInUserText(match[0], teamId);
    const id = ids[0];
    if (id && !tokens.has(id)) tokens.set(id, match[0]);
  }
  for (const id of attachmentIdsInUserText(text, teamId)) {
    if (!tokens.has(id)) tokens.set(id, `attachment:${id}`);
  }
  return tokens;
}

export function threadAuthorizedAttachmentIdsInText(
  deps: CoordinatorMcpDeps,
  text: string,
): string[] {
  const matched = new Set<string>(
    ownerAuthorizedAttachmentIdsInText(deps.db, deps.teamId, deps.threadId, text),
  );
  if (!deps.threadId || text.trim() === '') return [...matched];
  for (const id of attachmentIdsInUserText(text, deps.teamId)) {
    if (matched.has(id)) continue;
    if (isThreadAuthorizedAttachment(deps, deps.threadId, id)) {
      matched.add(id);
    }
  }
  return [...matched];
}

function stripAttachmentTokens(text: string, tokensToStrip: readonly string[]): string {
  if (tokensToStrip.length === 0) return text;
  let result = text;
  for (const token of tokensToStrip) {
    result = result.split(token).join('');
  }
  return result
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line, idx, arr) => !(line === '' && (idx === 0 || idx === arr.length - 1)))
    .join('\n')
    .trim();
}

export function parseScopeQuotes(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new HttpError(
      400,
      'scopeQuotes must be a non-empty array of verbatim substrings from the owner message(s)',
    );
  }
  const normalized: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || item.trim() === '') {
      throw new HttpError(
        400,
        'scopeQuotes entries must be non-empty verbatim substrings from the owner message(s)',
      );
    }
    normalized.push(item.trim());
  }
  return normalized;
}

export function coversAllNonAttachmentLines(segText: string, quotes: readonly string[]): boolean {
  const attachmentLines = new Set(parseAttachmentTokenLines(segText).map((ref) => ref.line.trim()));
  const nonAttachmentLines = segText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !attachmentLines.has(line));
  if (nonAttachmentLines.length === 0) return true;
  const quotedText = quotes.join('\n');
  return nonAttachmentLines.every((line) => quotedText.includes(line));
}

export function sliceOwnerSegmentsByScopeQuotes(
  ownerSegments: readonly TaskSegment[],
  rawScopeQuotes: readonly string[],
): TaskSegment[] {
  const segmentIndexMap = new Map<TaskSegment, number>();
  for (let idx = 0; idx < ownerSegments.length; idx++) {
    const seg = ownerSegments[idx];
    if (seg !== undefined) segmentIndexMap.set(seg, idx);
  }
  const groupedBySeg = new Map<TaskSegment, string[]>();
  const segmentOrder: TaskSegment[] = [];
  for (const quote of rawScopeQuotes) {
    const matched = ownerSegments.find((seg) => seg.text.includes(quote));
    if (matched === undefined) {
      throw new HttpError(
        400,
        `scopeQuotes entry "${quote.slice(0, 60)}" must be copied verbatim (exact substring) from the current owner message(s)`,
      );
    }
    let bucket = groupedBySeg.get(matched);
    if (bucket === undefined) {
      bucket = [];
      groupedBySeg.set(matched, bucket);
      segmentOrder.push(matched);
    }
    if (!bucket.includes(quote)) bucket.push(quote);
  }
  segmentOrder.sort((a, b) => (segmentIndexMap.get(a) ?? 0) - (segmentIndexMap.get(b) ?? 0));
  return segmentOrder.map((seg) => {
    const quotes = [...(groupedBySeg.get(seg) ?? [])].sort(
      (a, b) => seg.text.indexOf(a) - seg.text.indexOf(b),
    );
    const hasExplicitAttachment = quotes.some((q) => parseAttachmentTokenLines(q).length > 0);
    const shouldInheritSegmentAttachments =
      !hasExplicitAttachment && coversAllNonAttachmentLines(seg.text, quotes);
    const segAttachments = shouldInheritSegmentAttachments
      ? parseAttachmentTokenLines(seg.text).map((ref) => ref.line.trim())
      : [];
    const combinedLines = [...quotes];
    for (const tok of segAttachments) {
      if (!combinedLines.some((line) => line.includes(tok))) combinedLines.push(tok);
    }
    return {
      ...seg,
      text: combinedLines.join('\n'),
      source: seg.source.kind === 'chat' ? { ...seg.source, span: 'quote' } : seg.source,
    };
  });
}

export function parseOwnerMessageIds(
  args: Readonly<Record<string, unknown>>,
): string[] | undefined {
  if (args.ownerMessageIds === undefined) return undefined;
  if (
    !Array.isArray(args.ownerMessageIds) ||
    args.ownerMessageIds.some((id) => typeof id !== 'string' || id.trim() === '')
  ) {
    throw new HttpError(400, 'ownerMessageIds must be an array of non-empty message ids');
  }
  return args.ownerMessageIds.map((id) => id.trim());
}

interface ResolvedOwnerMessageEntry {
  readonly segment: TaskSegment;
  readonly displayText: string;
  readonly attachmentTokens: Map<string, string>;
}

function resolveOwnerMessages(
  deps: CoordinatorMcpDeps,
  ownerIds: readonly string[],
  strict: boolean,
): ResolvedOwnerMessageEntry[] {
  if (ownerIds.length === 0) return [];
  const threadId = deps.threadId;
  if (!threadId) {
    if (strict) {
      throw new HttpError(400, 'ownerMessageIds requires an active conversation thread');
    }
    return [];
  }
  const thread = deps.db
    .select({ id: chiefThread.id })
    .from(chiefThread)
    .where(and(eq(chiefThread.id, threadId), eq(chiefThread.teamId, deps.teamId)))
    .get();
  if (thread === undefined) {
    if (strict) {
      throw new HttpError(
        400,
        'ownerMessageIds must reference owner messages from this conversation',
      );
    }
    return [];
  }
  const rows = deps.db
    .select({
      id: chiefMessage.id,
      role: chiefMessage.role,
      content: chiefMessage.content,
      origin: chiefMessage.origin,
      sentByAgent: chiefMessage.sentByAgent,
    })
    .from(chiefMessage)
    .where(and(eq(chiefMessage.threadId, threadId), inArray(chiefMessage.id, [...ownerIds])))
    .all();
  const rowById = new Map(rows.map((row) => [row.id, row]));
  const entries: ResolvedOwnerMessageEntry[] = [];
  for (const messageId of ownerIds) {
    const row = rowById.get(messageId);
    if (row !== undefined && row.role === 'user' && isOwnerChiefMessageRow(row)) {
      const ownerText = extractChiefMessageText(row.content, '');
      const displayText = ownerSaidText(row.content);
      entries.push({
        segment: {
          author: 'owner',
          sourceRef: null,
          text: ownerText,
          source: { kind: 'chat', threadId, messageId, span: 'whole' },
        },
        displayText,
        attachmentTokens: attachmentTokenByIdInOwnerText(ownerText, deps.teamId),
      });
      continue;
    }
    if (row !== undefined && row.role === 'assistant' && row.sentByAgent !== true) {
      const card = askQuestionContentOf(row.content);
      if (card !== null && card.status === 'answered' && card.answeredBy !== 'coordinator') {
        const answerLines = oarQuestionOwnerAnswerTexts(card).join('\n');
        const segmentText =
          card.answers !== null ? askUserAnswersText(card, card.answers) : answerLines;
        entries.push({
          segment: {
            author: 'owner',
            sourceRef: null,
            text: segmentText,
            source: { kind: 'answer', threadId, requestId: messageId, span: 'whole' },
            context: {
              messages: [
                {
                  threadId,
                  messageId,
                  role: 'assistant',
                  text: card.questions
                    .map((question) => `${question.header}: ${question.question}`)
                    .join('\n'),
                },
              ],
              incomplete: false,
            },
          },
          displayText: answerLines,
          attachmentTokens: attachmentTokenByIdInOwnerText(answerLines, deps.teamId),
        });
        continue;
      }
    }
    if (strict) {
      throw new HttpError(
        400,
        `ownerMessageIds contains an invalid or non-owner message id: ${messageId}`,
      );
    }
  }
  return entries;
}

export function resolveExplicitOwnerSegments(
  deps: CoordinatorMcpDeps,
  explicitOwnerMessageIds: readonly string[],
): { readonly segments: TaskSegment[]; readonly attachmentIds: string[] } {
  const entries = resolveOwnerMessages(deps, explicitOwnerMessageIds, true);
  const segments: TaskSegment[] = [];
  const attachmentIds = new Set<string>();
  for (const entry of entries) {
    segments.push(entry.segment);
    for (const id of entry.attachmentTokens.keys()) {
      attachmentIds.add(id);
    }
  }
  return { segments, attachmentIds: [...attachmentIds] };
}

const TARGET_PATH_MAX_LENGTH = 200;
const TARGET_PATH_PROSE_PUNCT_RE = /[。！？，；]/;

export function validateTargetPaths(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new HttpError(400, 'targetPaths must be an array of repo-relative file paths or symbols');
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') {
      throw new HttpError(400, 'targetPaths entries must be strings');
    }
    const trimmed = item.trim();
    if (trimmed === '') {
      throw new HttpError(400, 'targetPaths entries must be non-empty');
    }
    if (trimmed.length > TARGET_PATH_MAX_LENGTH) {
      throw new HttpError(
        400,
        `targetPaths entry exceeds ${TARGET_PATH_MAX_LENGTH} characters; pass only file paths or symbols`,
      );
    }
    if (containsAttachmentToken(trimmed)) {
      throw new HttpError(
        400,
        'targetPaths must not contain attachment tokens; attachments bind automatically from owner messages',
      );
    }
    if (/[\r\n]/.test(trimmed) || trimmed.includes('://')) {
      throw new HttpError(
        400,
        `targetPaths entry "${trimmed.slice(0, 60)}" must be a repo path or symbol without newlines or URI schemes`,
      );
    }
    if (TARGET_PATH_PROSE_PUNCT_RE.test(trimmed) || trimmed.split(/\s+/).length >= 3) {
      throw new HttpError(
        400,
        `targetPaths entry "${trimmed.slice(0, 60)}" looks like prose; pass only concise file paths or symbol names`,
      );
    }
    if (!out.includes(trimmed)) out.push(trimmed);
  }
  return out.length > 0 ? out : undefined;
}

export type ForwardedOwnerMessageKind = 'whole' | 'quoted' | 'none';

export function resolveSteerOwnerAttachments(
  deps: CoordinatorMcpDeps,
  text: string,
  targetSessionId: string,
  explicitOwnerMessageIds?: readonly string[],
  scopeQuotes?: readonly string[],
): {
  readonly text: string;
  readonly grantAttachmentIds: readonly string[];
  readonly forwardedOwnerMessage: ForwardedOwnerMessageKind;
  readonly usedCurrentTurnWholeMessage: boolean;
} {
  const threadId = deps.threadId;
  if (!threadId) {
    if (explicitOwnerMessageIds !== undefined && explicitOwnerMessageIds.length > 0) {
      throw new HttpError(400, 'ownerMessageIds requires an active conversation thread');
    }
    if (scopeQuotes !== undefined) {
      throw new HttpError(
        400,
        'scopeQuotes requires a current owner chat message; on automation/wake turns pass text instead',
      );
    }
    return {
      text: renderForwardedSteerText({ ownerMessages: [], coordinatorNote: text }),
      grantAttachmentIds: [],
      forwardedOwnerMessage: 'none',
      usedCurrentTurnWholeMessage: false,
    };
  }
  const alreadyGranted = new Set<string>(
    deps.store.readSessionMetadata(targetSessionId)?.grantedAttachmentIds ?? [],
  );
  const granted = new Set<string>(threadAuthorizedAttachmentIdsInText(deps, text));
  const ownerIds =
    explicitOwnerMessageIds !== undefined
      ? [...explicitOwnerMessageIds]
      : currentTurnOwnerMessageIds(deps, threadId);
  const missingTokens: string[] = [];
  const forwardedOwnerTexts: string[] = [];
  const resolvedEntries = resolveOwnerMessages(
    deps,
    ownerIds,
    explicitOwnerMessageIds !== undefined,
  );
  if (scopeQuotes !== undefined) {
    if (resolvedEntries.length === 0) {
      throw new HttpError(
        400,
        'scopeQuotes requires a current owner chat message; on automation/wake turns pass text instead',
      );
    }
    const entryIndexMap = new Map<ResolvedOwnerMessageEntry, number>();
    for (let idx = 0; idx < resolvedEntries.length; idx++) {
      const entry = resolvedEntries[idx];
      if (entry !== undefined) entryIndexMap.set(entry, idx);
    }
    const groupedByEntry = new Map<ResolvedOwnerMessageEntry, string[]>();
    const entryOrder: ResolvedOwnerMessageEntry[] = [];
    for (const quote of scopeQuotes) {
      const matched = resolvedEntries.find((entry) => entry.displayText.includes(quote));
      if (matched === undefined) {
        throw new HttpError(
          400,
          `scopeQuotes entry "${quote.slice(0, 60)}" must be copied verbatim (exact substring) from the current owner message(s)`,
        );
      }
      let bucket = groupedByEntry.get(matched);
      if (bucket === undefined) {
        bucket = [];
        groupedByEntry.set(matched, bucket);
        entryOrder.push(matched);
      }
      if (!bucket.includes(quote)) bucket.push(quote);
    }
    entryOrder.sort((a, b) => (entryIndexMap.get(a) ?? 0) - (entryIndexMap.get(b) ?? 0));
    for (const entry of entryOrder) {
      const quotes = [...(groupedByEntry.get(entry) ?? [])].sort(
        (a, b) => entry.displayText.indexOf(a) - entry.displayText.indexOf(b),
      );
      const hasExplicitAttachment = quotes.some((q) => parseAttachmentTokenLines(q).length > 0);
      const shouldInheritAttachments =
        !hasExplicitAttachment && coversAllNonAttachmentLines(entry.displayText, quotes);
      const alreadyGrantedTokens: string[] = [];
      for (const [id, token] of entry.attachmentTokens) {
        const quotedIncludesToken = quotes.some((q) => q.includes(token) || q.includes(id));
        if (!shouldInheritAttachments && !quotedIncludesToken) continue;
        if (alreadyGranted.has(id)) {
          alreadyGrantedTokens.push(token);
          continue;
        }
        if (granted.has(id)) continue;
        granted.add(id);
        missingTokens.push(token);
      }
      const cleanedQuotes = stripAttachmentTokens(quotes.join('\n'), alreadyGrantedTokens);
      if (cleanedQuotes !== '') {
        forwardedOwnerTexts.push(cleanedQuotes);
      }
    }
    let relayedText = renderForwardedSteerText({
      ownerMessages: forwardedOwnerTexts,
      coordinatorNote: text,
    });
    const unincludedTokens = missingTokens.filter((token) => !relayedText.includes(token));
    if (unincludedTokens.length > 0) {
      relayedText = `${relayedText.trimEnd()}\n\n${unincludedTokens.join('\n')}`;
    }
    return {
      text: relayedText,
      grantAttachmentIds: [...granted],
      forwardedOwnerMessage: 'quoted',
      usedCurrentTurnWholeMessage: false,
    };
  }
  if (explicitOwnerMessageIds === undefined && text.trim() !== '' && resolvedEntries.length > 0) {
    throw new HttpError(
      400,
      'message_task cannot combine a Coordinator note (text) with the whole current-turn owner message. Pass scopeQuotes (exact verbatim substrings from the owner message(s)) to forward only the words for this task, omit text to forward the whole owner message, or pass ownerMessageIds: [] to send a Coordinator-only note without forwarding the owner message.',
    );
  }
  for (const entry of resolvedEntries) {
    const alreadyGrantedTokens: string[] = [];
    for (const [id, token] of entry.attachmentTokens) {
      if (alreadyGranted.has(id)) {
        alreadyGrantedTokens.push(token);
        continue;
      }
      if (granted.has(id)) continue;
      granted.add(id);
      missingTokens.push(token);
    }
    const cleanedOwnerText = stripAttachmentTokens(entry.displayText, alreadyGrantedTokens);
    if (cleanedOwnerText !== '') {
      forwardedOwnerTexts.push(cleanedOwnerText);
    }
  }
  let relayedText = renderForwardedSteerText({
    ownerMessages: forwardedOwnerTexts,
    coordinatorNote: text,
  });
  const unincludedTokens = missingTokens.filter((token) => !relayedText.includes(token));
  if (unincludedTokens.length > 0) {
    relayedText = `${relayedText.trimEnd()}\n\n${unincludedTokens.join('\n')}`;
  }
  const forwardedWhole = forwardedOwnerTexts.length > 0 || missingTokens.length > 0;
  return {
    text: relayedText,
    grantAttachmentIds: [...granted],
    forwardedOwnerMessage: forwardedWhole ? 'whole' : 'none',
    usedCurrentTurnWholeMessage:
      explicitOwnerMessageIds === undefined && resolvedEntries.length > 0,
  };
}

export function resolveTeamTodoRow(db: Db, teamId: string, ref: string) {
  const trimmed = ref.trim();
  const byId = db
    .select()
    .from(todo)
    .where(and(eq(todo.id, trimmed), eq(todo.teamId, teamId)))
    .get();
  if (byId) return byId;
  const seqMatch = /^#?(\d+)$/.exec(trimmed);
  if (!seqMatch) return undefined;
  const seqNum = Number.parseInt(seqMatch[1] ?? '', 10);
  if (!Number.isFinite(seqNum)) return undefined;
  return db
    .select()
    .from(todo)
    .where(and(eq(todo.seqNum, seqNum), eq(todo.teamId, teamId)))
    .get();
}

export function normalizeTodoRefs(
  args: Readonly<Record<string, unknown>>,
  toolName: string,
): string[] {
  const rawIds = Array.isArray(args.taskIds) ? args.taskIds : [];
  const uniqueIds = [
    ...new Set(rawIds.filter((v): v is string => typeof v === 'string' && v.trim() !== '')),
  ].slice(0, 50);
  if (uniqueIds.length === 0) {
    throw new HttpError(400, `${toolName} requires at least one taskId`);
  }
  return uniqueIds;
}

export function buildCoordinatorDispatchDeps(deps: CoordinatorMcpDeps): OarWorkerDispatchDeps {
  const effectiveUser = deps.user ?? (deps.db.select().from(user).get() as UserRecord | undefined);
  return {
    db: deps.db,
    machineHub: deps.machineHub,
    store: deps.store,
    teamId: deps.teamId,
    secretBox: deps.secretBox,
    githubAppIdentity: deps.githubAppIdentity,
    ...(deps.dataDir !== undefined ? { dataDir: deps.dataDir } : {}),
    ...(deps.hub !== undefined ? { hub: deps.hub } : {}),
    ...(deps.convHub !== undefined ? { convHub: deps.convHub } : {}),
    ...(deps.logger !== undefined ? { logger: deps.logger } : {}),
    ...quotaWaitDispatchPorts({
      db: deps.db,
      homeDir: deps.homeDir ?? deps.dataDir ?? '.',
      dataDir: deps.dataDir,
      oarStreamStore: deps.store,
      machineHub: deps.machineHub,
      secretBox: deps.secretBox,
      team: { id: deps.teamId },
      user: effectiveUser,
      githubAppIdentity: deps.githubAppIdentity,
      hub: deps.hub,
      convHub: deps.convHub,
      logger: deps.logger,
    }),
  };
}
export function resolveCoordinatorMachineName(
  deps: Pick<CoordinatorMcpDeps, 'db' | 'teamId'>,
  id: string | null | undefined,
): string | null {
  if (!id) return null;
  return coordinatorMachineNames(deps.db, deps.teamId).get(id) ?? null;
}
