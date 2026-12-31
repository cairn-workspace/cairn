import {
  ASK_USER_CARD_MAX_ATTACHMENTS,
  ASK_USER_QUESTION_KIND,
  type AskUserAttachment,
  type AskUserQuestion,
  extractInlineAttachmentRefs,
  isImageAttachmentExt,
  OAR_QUESTION_SESSION_PREFIX,
  redactSecrets,
  sanitizeAskUserQuestions,
  stripUnsafeRecommendations,
} from '@cairn/shared';
import { and, desc, eq, gte, inArray, ne, or, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import {
  attachment,
  chiefMessage,
  chiefThread,
  designVersion,
  oarSessionFollowup,
} from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { listSessionDeliverables } from '../../runtime/oar/worker-artifact-check.js';
import { askQuestionContentOf } from '../coordinator/coordinator-question-store.js';

interface CandidateRow {
  id: string;
  teamId: string;
  fileName: string;
  mimeType: string;
  storageKey: string;
  status: string;
  createdAt: number;
}

export interface ResolveQuestionAttachmentsInput {
  db: Db;
  teamId: string;
  questions: readonly AskUserQuestion[];
  explicitAttachmentIds?: readonly string[];
  sessionId?: string | null;
  todoId?: string | null;
  includeSessionDeliverables?: boolean;
  deliverablesSince?: number;
  dedupeAutoHtml?: boolean;
  stripUnsafe?: boolean;
}

export interface ResolvedQuestionAttachments {
  questions: AskUserQuestion[];
  attachments: AskUserAttachment[];
}

const COLS = {
  id: attachment.id,
  teamId: attachment.teamId,
  fileName: attachment.fileName,
  mimeType: attachment.mimeType,
  storageKey: attachment.storageKey,
  status: attachment.status,
  createdAt: attachment.createdAt,
};

const DOC_EXTS: readonly string[] = [
  'pdf',
  'md',
  'markdown',
  'txt',
  'doc',
  'docx',
  'rtf',
  'csv',
  'json',
  'xml',
  'yaml',
  'yml',
];

function extFrom(storageKey: string, fileName: string): string {
  const m = /\.([A-Za-z0-9]{1,10})$/.exec(storageKey) ?? /\.([A-Za-z0-9]{1,10})$/.exec(fileName);
  return m?.[1]?.toLowerCase() ?? 'bin';
}

function nameKeyOf(fileName: string): string {
  return fileName.trim().toLowerCase();
}

function tierOf(ext: string): number {
  if (ext === 'html' || ext === 'htm') return 0;
  if (DOC_EXTS.includes(ext)) return 1;
  if (isImageAttachmentExt(ext)) return 2;
  return 3;
}

function collectInlineRefs(questions: readonly AskUserQuestion[]): string[] {
  const refs: string[] = [];
  const seen = new Set<string>();
  const scan = (value: string | undefined) => {
    if (!value) return;
    for (const ref of extractInlineAttachmentRefs(value)) {
      if (!seen.has(ref)) {
        seen.add(ref);
        refs.push(ref);
      }
    }
  };
  for (const q of questions) {
    scan(q.question);
    for (const opt of q.options) {
      scan(opt.label);
      scan(opt.description);
    }
  }
  return refs;
}

function loadDesignSeqs(db: Db, teamId: string, ids: readonly string[]): Map<string, number> {
  const seqById = new Map<string, number>();
  if (ids.length === 0) return seqById;
  const rows = db
    .select({ attachmentId: designVersion.attachmentId, seq: designVersion.seq })
    .from(designVersion)
    .where(and(eq(designVersion.teamId, teamId), inArray(designVersion.attachmentId, [...ids])))
    .orderBy(desc(designVersion.seq))
    .all();
  for (const row of rows) {
    const prev = seqById.get(row.attachmentId);
    if (prev === undefined || row.seq > prev) seqById.set(row.attachmentId, row.seq);
  }
  return seqById;
}

function isHtmlExt(ext: string): boolean {
  return ext === 'html' || ext === 'htm';
}

function toAttachment(row: CandidateRow, seqById: ReadonlyMap<string, number>): AskUserAttachment {
  const seq = seqById.get(row.id);
  const ext = extFrom(row.storageKey, row.fileName);
  const mimeType = isHtmlExt(ext) ? 'text/html' : row.mimeType;
  return {
    attachmentId: row.id,
    key: row.storageKey,
    label: row.fileName,
    ext,
    ...(mimeType ? { mimeType } : {}),
    ...(seq !== undefined ? { seq } : {}),
  };
}

export function resolveWorkerDeliverablesSince(
  db: Db,
  input: {
    teamId: string;
    sessionId: string;
    todoId?: string | null;
    threadId?: string | null;
    excludeRequestId?: string;
  },
): number | undefined {
  const latestFollowup = db
    .select({ createdAt: oarSessionFollowup.createdAt })
    .from(oarSessionFollowup)
    .where(eq(oarSessionFollowup.sessionId, input.sessionId))
    .orderBy(desc(oarSessionFollowup.createdAt))
    .limit(1)
    .get();

  const conditions = [
    eq(chiefThread.teamId, input.teamId),
    eq(chiefMessage.role, 'assistant'),
    sql`instr(${chiefMessage.content}, ${ASK_USER_QUESTION_KIND}) > 0`,
  ];
  if (input.threadId) {
    conditions.push(eq(chiefMessage.threadId, input.threadId));
  }
  if (input.excludeRequestId) {
    conditions.push(ne(chiefMessage.id, input.excludeRequestId));
  }
  const priorRows = db
    .select({ content: chiefMessage.content, createdAt: chiefMessage.createdAt })
    .from(chiefMessage)
    .innerJoin(chiefThread, eq(chiefMessage.threadId, chiefThread.id))
    .where(and(...conditions))
    .orderBy(desc(chiefMessage.createdAt))
    .all();

  const sessionMarker = `${OAR_QUESTION_SESSION_PREFIX}${input.sessionId}`;
  let latestPriorQuestionAt = 0;
  for (const row of priorRows) {
    const card = askQuestionContentOf(row.content);
    if (!card) continue;
    const belongsToSession =
      card.askedFor?.includes(sessionMarker) === true ||
      card.merge?.sessionId === input.sessionId ||
      (input.todoId != null && card.todoId === input.todoId) ||
      card.forwardedFrom?.buildId === input.sessionId;
    if (!belongsToSession) continue;
    if (card.merge !== undefined && card.status !== 'answered') continue;
    latestPriorQuestionAt = row.createdAt;
    break;
  }

  const since = Math.max(latestFollowup?.createdAt ?? 0, latestPriorQuestionAt);
  return since > 0 ? since : undefined;
}

export function resolveQuestionAttachments(
  input: ResolveQuestionAttachmentsInput,
): ResolvedQuestionAttachments {
  const { db, teamId } = input;
  const redacted = redactSecrets(input.questions).value as AskUserQuestion[];
  const perQuestionExplicitIds = redacted.map((q) => [...new Set(q.attachmentIds ?? [])]);
  const explicitIds = [
    ...new Set([...(input.explicitAttachmentIds ?? []), ...perQuestionExplicitIds.flat()]),
  ];
  const explicitRows: CandidateRow[] = [];
  const explicitRowById = new Map<string, CandidateRow>();

  if (explicitIds.length > 0) {
    const rows = db.select(COLS).from(attachment).where(inArray(attachment.id, explicitIds)).all();
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const id of explicitIds) {
      const row = byId.get(id);
      if (!row) throw new HttpError(400, `Attachment ${id} not found`, 'attachment-not-found');
      if (row.teamId !== teamId)
        throw new HttpError(
          403,
          `Attachment ${id} belongs to another team`,
          'attachment-forbidden',
        );
      if (row.status !== 'ready')
        throw new HttpError(400, `Attachment ${id} is not ready`, 'attachment-not-ready');
      explicitRows.push(row);
      explicitRowById.set(row.id, row);
    }
  }

  const inlineRefs = collectInlineRefs(redacted);
  const inlineLookup = new Map<string, CandidateRow>();
  const inlineRows: CandidateRow[] = [];
  if (inlineRefs.length > 0) {
    const rows = db
      .select(COLS)
      .from(attachment)
      .where(
        and(
          eq(attachment.teamId, teamId),
          eq(attachment.status, 'ready'),
          or(inArray(attachment.id, inlineRefs), inArray(attachment.storageKey, inlineRefs)),
        ),
      )
      .all();
    for (const r of rows) {
      inlineLookup.set(r.id, r);
      inlineLookup.set(r.storageKey, r);
    }
    const seen = new Set<string>();
    for (const ref of inlineRefs) {
      const row = inlineLookup.get(ref);
      if (row && !seen.has(row.id)) {
        seen.add(row.id);
        inlineRows.push(row);
      }
    }
  }

  const autoRows: CandidateRow[] = [];
  const shouldIncludeDeliverables =
    input.deliverablesSince !== undefined || input.includeSessionDeliverables === true;
  if (shouldIncludeDeliverables && (input.sessionId || input.todoId)) {
    const deliverableIds = listSessionDeliverables(db, {
      teamId,
      sessionId: input.sessionId ?? null,
      todoId: input.todoId ?? null,
      ...(input.deliverablesSince !== undefined ? { sinceMs: input.deliverablesSince } : {}),
    }).map((d) => d.id);
    if (deliverableIds.length > 0) {
      autoRows.push(
        ...db
          .select(COLS)
          .from(attachment)
          .where(
            and(
              eq(attachment.teamId, teamId),
              eq(attachment.status, 'ready'),
              inArray(attachment.id, deliverableIds),
              ...(input.deliverablesSince !== undefined
                ? [gte(attachment.createdAt, input.deliverablesSince)]
                : []),
            ),
          )
          .all(),
      );
    }
  }

  const allIds = [...new Set([...explicitRows, ...inlineRows, ...autoRows].map((r) => r.id))];
  const seqById = loadDesignSeqs(db, teamId, allIds);
  const selected: CandidateRow[] = [];
  const selectedIds = new Set<string>();
  const pinnedNames = new Set<string>();

  for (const row of [...explicitRows, ...inlineRows]) {
    if (selected.length >= ASK_USER_CARD_MAX_ATTACHMENTS) break;
    if (selectedIds.has(row.id)) continue;
    selectedIds.add(row.id);
    pinnedNames.add(nameKeyOf(row.fileName));
    selected.push(row);
  }

  const latestByName = new Map<string, CandidateRow>();
  for (const row of autoRows) {
    if (selectedIds.has(row.id)) continue;
    const nk = nameKeyOf(row.fileName);
    if (pinnedNames.has(nk)) continue;
    const prev = latestByName.get(nk);
    if (!prev) {
      latestByName.set(nk, row);
      continue;
    }
    const prevSeq = seqById.get(prev.id) ?? 0;
    const nextSeq = seqById.get(row.id) ?? 0;
    if (
      row.createdAt > prev.createdAt ||
      (row.createdAt === prev.createdAt && nextSeq >= prevSeq)
    ) {
      latestByName.set(nk, row);
    }
  }

  const sortedAuto = [...latestByName.values()].sort((a, b) => {
    const td =
      tierOf(extFrom(a.storageKey, a.fileName)) - tierOf(extFrom(b.storageKey, b.fileName));
    if (td !== 0) return td;
    if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
    return (seqById.get(b.id) ?? 0) - (seqById.get(a.id) ?? 0);
  });

  const dedupeAutoHtml = input.dedupeAutoHtml === true && explicitRows.length === 0;
  let hasHtmlDeliverable = selected.some((r) => isHtmlExt(extFrom(r.storageKey, r.fileName)));
  for (const row of sortedAuto) {
    if (selected.length >= ASK_USER_CARD_MAX_ATTACHMENTS) break;
    const html = isHtmlExt(extFrom(row.storageKey, row.fileName));
    if (dedupeAutoHtml && html && hasHtmlDeliverable) continue;
    selectedIds.add(row.id);
    selected.push(row);
    if (html) hasHtmlDeliverable = true;
  }

  const prepared = input.stripUnsafe === false ? redacted : stripUnsafeRecommendations(redacted);
  const sanitized = sanitizeAskUserQuestions(prepared, {
    resolveAttachment: (ref) => {
      const match = inlineLookup.get(ref);
      return match && selectedIds.has(match.id) ? match.id : null;
    },
  });
  const questions: AskUserQuestion[] = sanitized.map((q, index) => {
    const { attachmentIds: _dropIds, files: _dropFiles, attachments: existingAtts, ...rest } = q;
    const ids = perQuestionExplicitIds[index] ?? [];
    const resolvedForQuestion: AskUserAttachment[] = [];
    const seenForQuestion = new Set<string>();
    for (const id of ids) {
      const row = explicitRowById.get(id);
      if (!row || seenForQuestion.has(row.id)) continue;
      seenForQuestion.add(row.id);
      resolvedForQuestion.push(toAttachment(row, seqById));
      if (resolvedForQuestion.length >= ASK_USER_CARD_MAX_ATTACHMENTS) break;
    }
    for (const att of existingAtts ?? []) {
      if (seenForQuestion.has(att.attachmentId)) continue;
      seenForQuestion.add(att.attachmentId);
      resolvedForQuestion.push(att);
      if (resolvedForQuestion.length >= ASK_USER_CARD_MAX_ATTACHMENTS) break;
    }
    return {
      ...rest,
      ...(resolvedForQuestion.length > 0 ? { attachments: resolvedForQuestion } : {}),
    };
  });

  return {
    questions,
    attachments: selected.map((r) => toAttachment(r, seqById)),
  };
}

export function mergeQuestionAttachments(
  existing: readonly AskUserAttachment[] | undefined,
  incoming: readonly AskUserAttachment[] | undefined,
): AskUserAttachment[] {
  const merged: AskUserAttachment[] = [];
  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  for (const list of [incoming ?? [], existing ?? []]) {
    for (const item of list) {
      if (merged.length >= ASK_USER_CARD_MAX_ATTACHMENTS) return merged;
      const nk = nameKeyOf(item.label);
      if (seenIds.has(item.attachmentId) || seenNames.has(nk)) continue;
      seenIds.add(item.attachmentId);
      seenNames.add(nk);
      merged.push(item);
    }
  }
  return merged;
}
