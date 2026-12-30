import {
  appendDecisionsNote,
  extractCoordinatorBriefing,
  isIssueSourcedTask,
  ownerWordsOfWorkerPrompt,
  renderForwardedWorkerPrompt,
  renderTaskText,
  segmentKey,
  TASK_BRIEFING_MAX_CHARS,
  type TaskDecision,
  type TaskRequest,
  type TaskSegment,
  type TurnOrigin,
} from '@cairn/shared';
import type { Db } from '../../db/client.js';
import type { todo } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { attachmentIdsInUserText } from '../../runtime/conversations/attachment-authorization.js';
import { ownerAuthorizedAttachmentIdsInText } from '../coordinator/coordinator-attachment-tool.js';
import type { OarStreamStore } from './oar-stream-store.js';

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
    turnOrigin: DispatchOrigin;
    scopedTurnSegment?: TaskSegment | undefined;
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

  const seenKeys = new Set(baseSegments.map((seg) => segmentKey(seg.source)));
  const seenTexts = new Set(baseSegments.map((seg) => seg.text.normalize('NFC').trim()));
  const extraTurnSegments =
    opts.scopedTurnSegment !== undefined
      ? [opts.scopedTurnSegment].filter((seg) => {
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
    ...(mergedBriefing !== undefined ? { briefing: mergedBriefing } : {}),
  };

  const renderedWorkerPrompt = renderForwardedWorkerPrompt(request);
  const workerPrompt = appendTaskDecisionsOnce(renderedWorkerPrompt, originTodo.decisions);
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
