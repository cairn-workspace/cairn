import {
  appendDecisionsNote,
  extractCoordinatorBriefing,
  isIssueSourcedTask,
  neutralizeIssueAttachmentTokens,
  ownerWordsOfWorkerPrompt,
  redactSecrets,
  renderForwardedWorkerPrompt,
  renderTaskText,
  segmentKey,
  TASK_BRIEFING_MAX_CHARS,
  type TaskDecision,
  type TaskRequest,
  type TaskSegment,
  type TurnOrigin,
} from '@cairn/shared';
import { and, desc, eq, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { build, message, type todo } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { attachmentIdsInUserText } from '../../runtime/conversations/attachment-authorization.js';
import { ownerAuthorizedAttachmentIdsInText } from '../coordinator/coordinator-attachment-tool.js';
import { extractText } from '../coordinator/helpers.js';
import type { OarStreamStore } from './oar-stream-store.js';
import { listSessionDeliverables } from './worker-artifact-check.js';

type TodoRow = typeof todo.$inferSelect;

export interface DispatchOrigin {
  readonly turnOrigin: TurnOrigin;
  readonly request?: TaskRequest;
}

export interface ResolvedDispatchRequest {
  readonly origin: DispatchOrigin;
  readonly workerPrompt: string;
  readonly storedPrompt: string;
  readonly ownerAttachmentTexts: readonly string[];
  readonly inheritedAttachmentIds: readonly string[];
  readonly inheritedDecisions: readonly TaskDecision[];
  readonly inheritedUserSpecAttachmentIds: readonly string[];
}

const SUBSTANTIVE_TEXT_RE = /[\p{L}\p{N}]/u;
const PRIOR_CONCLUSION_MAX_CHARS = 2000;

function buildPriorWorkerHandoff(
  deps: { db: Db; teamId: string },
  originTodo: TodoRow,
): { block: string; artifactIds: readonly string[] } | null {
  const buildId = originTodo.latestBuildId;
  if (buildId === null) return null;
  const rawReply =
    deps.db
      .select({ content: message.content })
      .from(message)
      .where(
        and(
          eq(message.conversationId, buildId),
          eq(message.role, 'assistant'),
          sql`coalesce(case when json_valid(${message.content}) then json_extract(${message.content}, '$.kind') end, '') not in ('modelCall', 'toolcall')`,
        ),
      )
      .orderBy(desc(message.createdAt), sql`rowid desc`)
      .limit(10)
      .all()
      .map((row) => extractText(row.content)?.trim() ?? '')
      .find((text) => text !== '') ??
    (deps.db
      .select({ line: build.reportLine })
      .from(build)
      .where(eq(build.id, buildId))
      .get()
      ?.line?.trim() ||
      null);
  const deliverables = listSessionDeliverables(deps.db, {
    teamId: deps.teamId,
    sessionId: buildId,
    todoId: originTodo.id,
  });
  const lines: string[] = [
    `[Prior Worker conclusion (sourceTodoId=${originTodo.id}, sessionId=${buildId}, mode=${originTodo.mode})]`,
  ];
  if (rawReply !== null) {
    const chars = Array.from(rawReply);
    const clipped =
      chars.length > PRIOR_CONCLUSION_MAX_CHARS
        ? `${chars.slice(0, PRIOR_CONCLUSION_MAX_CHARS).join('')}…`
        : chars.join('');
    lines.push(neutralizeIssueAttachmentTokens(String(redactSecrets(clipped).value)));
  }
  if (deliverables.length > 0) {
    lines.push('Attached artifacts:');
    for (const d of deliverables) {
      lines.push(`- ${d.fileName} (attachment:${d.id})`);
    }
  }
  lines.push(`Peer thread (read-only): todoId=${originTodo.id}, sessionId=${buildId}`);
  lines.push('[End of prior Worker conclusion]');
  return { block: lines.join('\n'), artifactIds: deliverables.map((d) => d.id) };
}

function clampBriefing(text: string): string {
  if (text.length <= TASK_BRIEFING_MAX_CHARS) return text;
  const sliced = text.slice(0, TASK_BRIEFING_MAX_CHARS);
  return (/[\uD800-\uDBFF]$/.test(sliced) ? sliced.slice(0, -1) : sliced).trimEnd();
}

export function hasSubstantiveSegmentContent(segment: TaskSegment, teamId: string): boolean {
  if (SUBSTANTIVE_TEXT_RE.test(segment.text)) return true;
  if (attachmentIdsInUserText(segment.text, teamId).length > 0) return true;
  return (segment.context?.messages.length ?? 0) > 0;
}

export function mergeCoordinatorBriefings(
  prior: string | undefined,
  next: string | undefined,
): string | undefined {
  const trimmedPrior = prior?.trim() || undefined;
  const trimmedNext = next?.trim() || undefined;
  if (trimmedPrior === undefined && trimmedNext === undefined) return undefined;
  if (trimmedPrior === undefined) return clampBriefing(trimmedNext ?? '');
  if (trimmedNext === undefined) return clampBriefing(trimmedPrior);
  if (trimmedNext.includes(trimmedPrior)) return clampBriefing(trimmedNext);
  if (trimmedPrior.includes(trimmedNext)) return clampBriefing(trimmedPrior);
  const combined = `${trimmedPrior}\n\n${trimmedNext}`;
  if (combined.length <= TASK_BRIEFING_MAX_CHARS) return combined;
  if (trimmedNext.length >= TASK_BRIEFING_MAX_CHARS) return clampBriefing(trimmedNext);
  const priorBudget = TASK_BRIEFING_MAX_CHARS - trimmedNext.length - 2;
  if (priorBudget <= 0) return clampBriefing(trimmedNext);
  const slicedPrior = trimmedPrior.slice(0, priorBudget);
  const safePrior = (
    /[\uD800-\uDBFF]$/.test(slicedPrior) ? slicedPrior.slice(0, -1) : slicedPrior
  ).trimEnd();
  return safePrior === '' ? clampBriefing(trimmedNext) : `${safePrior}\n\n${trimmedNext}`;
}

export function inheritTodoRequestState(
  deps: { db: Db; store: OarStreamStore; teamId: string },
  originTodo: TodoRow,
  opts: {
    rawPrompt?: string | undefined;
    rawBriefing?: string | undefined;
    targetPaths?: readonly string[] | undefined;
    turnOrigin: DispatchOrigin;
    scopedTurnSegments?: readonly TaskSegment[] | undefined;
    includePriorWorkerHandoff?: boolean | undefined;
  },
): ResolvedDispatchRequest {
  const priorSessionMeta =
    originTodo.latestBuildId !== null
      ? deps.store.readSessionMetadata(originTodo.latestBuildId)
      : null;
  const priorSessionPrompt = priorSessionMeta?.prompt;
  const issueTask = isIssueSourcedTask(originTodo);

  let baseSegments: TaskSegment[];
  if (originTodo.request !== null && originTodo.request.segments.length > 0) {
    baseSegments = originTodo.request.segments;
  } else if (originTodo.spec.trim() !== '') {
    baseSegments = [
      {
        source: { kind: 'todo', todoId: originTodo.id, segment: null, span: 'whole' },
        author: issueTask ? 'third-party' : 'owner',
        sourceRef: issueTask ? (originTodo.sourceRef ?? null) : null,
        text: originTodo.spec,
      },
    ];
  } else if (priorSessionPrompt?.trim()) {
    const cleaned =
      ownerWordsOfWorkerPrompt(priorSessionPrompt).trim() || priorSessionPrompt.trim();
    baseSegments = [
      {
        source: { kind: 'todo', todoId: originTodo.id, segment: null, span: 'whole' },
        author: 'owner',
        sourceRef: null,
        text: cleaned,
      },
    ];
  } else if (opts.rawPrompt?.trim()) {
    baseSegments = [
      {
        source: { kind: 'todo', todoId: originTodo.id, segment: null, span: 'whole' },
        author: 'owner',
        sourceRef: null,
        text: opts.rawPrompt.trim(),
      },
    ];
  } else if (originTodo.title.trim() !== '') {
    baseSegments = [
      {
        source: { kind: 'todo', todoId: originTodo.id, segment: null, span: 'whole' },
        author: 'owner',
        sourceRef: null,
        text: originTodo.title.trim(),
      },
    ];
  } else {
    baseSegments = [];
  }

  const priorBriefing =
    originTodo.request?.briefing?.trim() ||
    (priorSessionPrompt !== undefined ? extractCoordinatorBriefing(priorSessionPrompt) : undefined);
  const mergedBriefing = mergeCoordinatorBriefings(priorBriefing, opts.rawBriefing);
  const mergedTargetPaths = [
    ...new Set([...(originTodo.request?.targetPaths ?? []), ...(opts.targetPaths ?? [])]),
  ];

  const seenKeys = new Set(baseSegments.map((seg) => segmentKey(seg.source)));
  const seenTexts = new Set(baseSegments.map((seg) => seg.text.normalize('NFC').trim()));
  const extraTurnSegments =
    opts.scopedTurnSegments !== undefined && opts.scopedTurnSegments.length > 0
      ? opts.scopedTurnSegments.filter((seg) => {
          const norm = seg.text.normalize('NFC').trim();
          if (seenTexts.has(norm)) return false;
          seenTexts.add(norm);
          return true;
        })
      : (opts.turnOrigin.request?.segments ?? []).filter((seg) => {
          if (!hasSubstantiveSegmentContent(seg, deps.teamId)) return false;
          const key = segmentKey(seg.source);
          const norm = seg.text.normalize('NFC').trim();
          if (seenKeys.has(key) || seenTexts.has(norm)) return false;
          seenKeys.add(key);
          seenTexts.add(norm);
          return true;
        });

  const segments = [...baseSegments, ...extraTurnSegments];
  if (segments.length === 0) {
    throw new HttpError(
      400,
      'Source task has no requirement text to inherit; pass prompt explicitly.',
    );
  }

  const request: TaskRequest = {
    segments,
    siblings: originTodo.request?.siblings ?? [],
    difficulty: originTodo.request?.difficulty ?? null,
    titleSource: originTodo.request?.titleSource ?? (issueTask ? 'third-party' : 'coordinator'),
    titleSourceRef:
      originTodo.request?.titleSourceRef ?? (issueTask ? (originTodo.sourceRef ?? null) : null),
    ...(mergedTargetPaths.length > 0 ? { targetPaths: mergedTargetPaths } : {}),
    ...(mergedBriefing !== undefined ? { briefing: mergedBriefing } : {}),
  };

  const renderedWorkerPrompt = renderForwardedWorkerPrompt(request);
  const withDecisions = appendTaskDecisionsOnce(renderedWorkerPrompt, originTodo.decisions);
  const priorHandoff =
    opts.includePriorWorkerHandoff === true
      ? buildPriorWorkerHandoff({ db: deps.db, teamId: deps.teamId }, originTodo)
      : null;
  const workerPrompt =
    priorHandoff !== null ? `${withDecisions}\n\n${priorHandoff.block}` : withDecisions;
  const storedPrompt = renderTaskText(request);

  const ownerAttachmentTexts: string[] = [];
  for (const seg of request.segments) {
    if (seg.author !== 'owner') continue;
    if (seg.source.kind !== 'answer') ownerAttachmentTexts.push(seg.text);
    for (const msg of seg.context?.messages ?? []) {
      if (msg.role === 'user') ownerAttachmentTexts.push(msg.text);
    }
  }
  if (!issueTask && originTodo.spec.trim() !== '') {
    ownerAttachmentTexts.push(originTodo.spec);
  }

  const inheritedIds = new Set<string>([
    ...originTodo.userSpecAttachmentIds,
    ...originTodo.userMessageAttachmentIds,
    ...(priorSessionMeta?.grantedAttachmentIds ?? []),
    ...(priorHandoff?.artifactIds ?? []),
  ]);
  for (const seg of request.segments) {
    if (seg.author === 'owner' && seg.source.kind === 'answer') {
      for (const id of ownerAuthorizedAttachmentIdsInText(
        deps.db,
        deps.teamId,
        seg.source.threadId,
        seg.text,
      )) {
        inheritedIds.add(id);
      }
    }
  }

  const turnOrigin: TurnOrigin =
    extraTurnSegments.length > 0 && opts.turnOrigin.turnOrigin === 'woken'
      ? 'woken'
      : (originTodo.turnOrigin ?? opts.turnOrigin.turnOrigin);

  return {
    origin: { turnOrigin, request },
    workerPrompt,
    storedPrompt,
    ownerAttachmentTexts,
    inheritedAttachmentIds: [...inheritedIds],
    inheritedDecisions: originTodo.decisions,
    inheritedUserSpecAttachmentIds: originTodo.userSpecAttachmentIds,
  };
}

export function appendTaskDecisionsOnce(
  prompt: string,
  decisions: readonly TaskDecision[] | undefined,
): string {
  if (decisions === undefined || decisions.length === 0) return prompt;
  if (prompt.includes('[cairn task decisions:')) return prompt;
  return appendDecisionsNote(prompt, decisions);
}
