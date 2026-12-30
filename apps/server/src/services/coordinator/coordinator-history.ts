import { redactSecrets } from '@cairn/shared';
import { and, asc, desc, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { chiefMessage, chiefThread, project } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import {
  readAttachmentMeta,
  resolveToolAttachmentId,
} from '../../runtime/conversations/attachments.js';
import { compactionMarkerOf } from '../../runtime/conversations/compaction-state.js';
import { isContextResetContent } from '../../runtime/conversations/context-reset.js';
import {
  historyMessageText,
  historySearchText,
  readConversationPage,
} from '../../runtime/conversations/conversation-page.js';
import { formatVisualPageText } from '../../runtime/conversations/visual-page-text.js';
import { listedProjects } from '../../state/projects/project-scope.js';
import { notChiefSideThread } from './coordinator-rows.js';

const HISTORY_TRUST = 'untrusted-history';
const SEARCH_DEFAULT_LIMIT = 10;
const SEARCH_MAX_LIMIT = 50;
const SEARCH_MAX_TERMS = 10;
const SNIPPET_CHARS = 200;
const SNIPPET_LEAD_CHARS = 80;
const SEARCH_BATCH_ROWS = 200;
export const SEARCH_SCAN_CAP_ROWS = 2000;
const READ_MAX_IDS = 20;
export const READ_DEFAULT_CHARS = 8000;
export const READ_MAX_CHARS = 20000;
export const READ_CALL_BUDGET_CHARS = 40000;
const WORK_STEPS_PAGE_CHARS = 4000;
const TOOL_ARGS_PREVIEW_CHARS = 200;

export interface HistoryScope {
  threadId: string;
  userId: string;
  teamId: string;
}

export function requireOwnThread(
  db: Db,
  scope: HistoryScope,
): { id: string; projectId: string | null } {
  const thread = db
    .select({ id: chiefThread.id, projectId: chiefThread.projectId })
    .from(chiefThread)
    .where(
      and(
        eq(chiefThread.id, scope.threadId),
        eq(chiefThread.userId, scope.userId),
        eq(chiefThread.teamId, scope.teamId),
      ),
    )
    .get();
  if (!thread) throw new HttpError(404, `chief thread ${scope.threadId}`);
  return thread;
}

export function foldSearchText(text: string): string {
  return text.normalize('NFKC').toLowerCase();
}

function originalOffset(text: string, foldedIndex: number): number {
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (foldSearchText(text.slice(0, mid)).length >= foldedIndex) high = mid;
    else low = mid + 1;
  }
  return low;
}

export function snippetAround(
  text: string,
  folded: string,
  foldedTerms: string[],
  opts?: { maxChars?: number; leadChars?: number },
): string {
  const maxChars = opts?.maxChars ?? SNIPPET_CHARS;
  const leadChars = opts?.leadChars ?? SNIPPET_LEAD_CHARS;
  const index = Math.min(...foldedTerms.map((term) => folded.indexOf(term)).filter((i) => i >= 0));
  const start = Math.max(0, originalOffset(text, index) - leadChars);
  return text.slice(start, start + maxChars);
}

interface ResetMarker {
  id: string;
  createdAt: number;
  rowid: number;
}

interface HistoryCursorPayload {
  v: 1;
  threadId: string;
  resetMarkerId: string | null;
  anchorId: string;
  query?: string;
}

function latestContextReset(db: Db, threadId: string): ResetMarker | null {
  const rows = db
    .select({
      id: chiefMessage.id,
      createdAt: chiefMessage.createdAt,
      rowid: sql<number>`rowid`,
      content: chiefMessage.content,
    })
    .from(chiefMessage)
    .where(and(eq(chiefMessage.threadId, threadId), eq(chiefMessage.role, 'system')))
    .orderBy(desc(chiefMessage.createdAt), sql`rowid desc`)
    .limit(50)
    .all();
  for (const row of rows) {
    if (isContextResetContent(row.content)) {
      return { id: row.id, createdAt: row.createdAt, rowid: row.rowid };
    }
  }
  return null;
}

function isRowBeforeReset(
  row: { createdAt: number; rowid: number },
  reset: ResetMarker | null,
): boolean {
  if (reset === null) return false;
  return (
    row.createdAt < reset.createdAt ||
    (row.createdAt === reset.createdAt && row.rowid <= reset.rowid)
  );
}

function encodeHistoryCursor(payload: HistoryCursorPayload): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function tryDecodeHistoryCursor(raw: string): HistoryCursorPayload | null {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as unknown;
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      (parsed as { v?: unknown }).v !== 1 ||
      typeof (parsed as { threadId?: unknown }).threadId !== 'string' ||
      typeof (parsed as { anchorId?: unknown }).anchorId !== 'string'
    ) {
      return null;
    }
    const marker = (parsed as { resetMarkerId?: unknown }).resetMarkerId;
    if (marker !== null && typeof marker !== 'string') return null;
    const query = (parsed as { query?: unknown }).query;
    if (query !== undefined && typeof query !== 'string') return null;
    return {
      v: 1,
      threadId: (parsed as { threadId: string }).threadId,
      resetMarkerId: marker,
      anchorId: (parsed as { anchorId: string }).anchorId,
      ...(query !== undefined ? { query } : {}),
    };
  } catch {
    return null;
  }
}

function assertValidCursor(
  payload: HistoryCursorPayload,
  scope: HistoryScope,
  reset: ResetMarker | null,
  expectedQuery?: string,
): void {
  if (payload.threadId !== scope.threadId) {
    throw new HttpError(400, 'invalid params.cursor: wrong thread');
  }
  if (payload.resetMarkerId !== (reset?.id ?? null)) {
    throw new HttpError(400, 'invalid params.cursor: stale cursor across context reset');
  }
  if (expectedQuery !== undefined && payload.query !== expectedQuery) {
    throw new HttpError(400, 'invalid params.cursor: query mismatch');
  }
}

export async function searchHistory(
  db: Db,
  scope: HistoryScope,
  input: { query: string; limit?: number; before?: string; cursor?: string },
) {
  const terms = input.query.split(/\s+/).filter((term) => term !== '');
  if (terms.length === 0) throw new HttpError(400, 'invalid params.query: expected a search term');
  if (terms.length > SEARCH_MAX_TERMS)
    throw new HttpError(400, `invalid params.query: at most ${SEARCH_MAX_TERMS} terms`);
  requireOwnThread(db, scope);
  const reset = latestContextReset(db, scope.threadId);
  let beforeId = input.before;
  if (input.cursor !== undefined) {
    const decoded = tryDecodeHistoryCursor(input.cursor);
    if (decoded === null) throw new HttpError(400, 'invalid params.cursor: malformed cursor');
    assertValidCursor(decoded, scope, reset, input.query);
    beforeId = decoded.anchorId;
  }
  const limit = Math.min(
    SEARCH_MAX_LIMIT,
    Math.max(1, Math.floor(input.limit ?? SEARCH_DEFAULT_LIMIT)),
  );
  const fields = {
    id: chiefMessage.id,
    role: chiefMessage.role,
    content: chiefMessage.content,
    projectId: chiefMessage.projectId,
    createdAt: chiefMessage.createdAt,
    rowid: sql<number>`rowid`,
  };
  const inThread = eq(chiefMessage.threadId, scope.threadId);
  const anchor =
    beforeId === undefined
      ? undefined
      : db
          .select(fields)
          .from(chiefMessage)
          .where(and(inThread, eq(chiefMessage.id, beforeId)))
          .get();
  if (beforeId !== undefined && anchor === undefined)
    throw new HttpError(404, `chief message ${beforeId}`);
  const foldedTerms = terms.map(foldSearchText);
  const hits: {
    id: string;
    role: string;
    createdAt: number;
    projectId: string | null;
    snippet: string;
    beforeReset?: true;
  }[] = [];
  let position = anchor;
  let scanned = 0;
  const cursorFor = (anchorId: string | null) =>
    anchorId === null
      ? null
      : encodeHistoryCursor({
          v: 1,
          threadId: scope.threadId,
          resetMarkerId: reset?.id ?? null,
          anchorId,
          query: input.query,
        });
  for (;;) {
    const batch = db
      .select(fields)
      .from(chiefMessage)
      .where(
        and(
          inThread,
          position === undefined
            ? undefined
            : or(
                lt(chiefMessage.createdAt, position.createdAt),
                and(eq(chiefMessage.createdAt, position.createdAt), sql`rowid < ${position.rowid}`),
              ),
        ),
      )
      .orderBy(desc(chiefMessage.createdAt), sql`rowid desc`)
      .limit(SEARCH_BATCH_ROWS)
      .all();
    for (const row of batch) {
      if (isContextResetContent(row.content)) continue;
      const text = historySearchText(row.content);
      const folded = foldSearchText(text);
      if (!foldedTerms.every((term) => folded.includes(term))) continue;
      if (hits.length === limit) {
        const nextBefore = hits.at(-1)?.id ?? null;
        return {
          trust: HISTORY_TRUST,
          hits,
          truncated: false,
          nextBefore,
          nextCursor: cursorFor(nextBefore),
        };
      }
      hits.push({
        id: row.id,
        role: row.role,
        createdAt: row.createdAt,
        projectId: row.projectId,
        snippet: snippetAround(text, folded, foldedTerms),
        ...(isRowBeforeReset(row, reset) ? { beforeReset: true as const } : {}),
      });
    }
    if (batch.length < SEARCH_BATCH_ROWS) {
      return {
        trust: HISTORY_TRUST,
        hits,
        truncated: false,
        nextBefore: null,
        nextCursor: null,
      };
    }
    position = batch.at(-1);
    scanned += batch.length;
    if (scanned >= SEARCH_SCAN_CAP_ROWS) {
      const nextBefore = position?.id ?? null;
      return {
        trust: HISTORY_TRUST,
        hits,
        truncated: true,
        nextBefore,
        nextCursor: cursorFor(nextBefore),
      };
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function pagingInt(
  value: number | undefined,
  name: string,
  fallback: number,
  [min, max]: [number, number],
) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max)
    throw new HttpError(400, `invalid params.${name}: expected an integer from ${min} to ${max}`);
  return value;
}

function attachmentRefsOfContent(content: unknown): string[] {
  const raw = typeof content === 'string' ? content : JSON.stringify(content ?? '');
  const refs: string[] = [];
  const seen = new Set<string>();
  for (const match of raw.matchAll(/attachment:([^\s)\]"']+)/g)) {
    const ref = match[1];
    if (ref && !seen.has(ref)) {
      seen.add(ref);
      refs.push(ref);
    }
  }
  return refs;
}

function isHtmlAttachment(meta: { fileName: string; mimeType: string }): boolean {
  if (meta.mimeType.toLowerCase().includes('html')) return true;
  return /\.(?:html|htm)$/i.test(meta.fileName);
}

function htmlAttachmentTexts(
  db: Db,
  teamId: string,
  attachmentsDir: string | undefined,
  content: unknown,
): { fileName: string; formattedText: string }[] {
  if (!attachmentsDir) return [];
  const out: { fileName: string; formattedText: string }[] = [];
  for (const ref of attachmentRefsOfContent(content)) {
    try {
      const attachmentId = resolveToolAttachmentId(db, teamId, ref);
      const meta = readAttachmentMeta({ db, attachmentsDir }, teamId, attachmentId);
      if (!isHtmlAttachment(meta)) continue;
      out.push({
        fileName: meta.fileName,
        formattedText: formatVisualPageText(meta.content),
      });
    } catch (err) {
      console.warn('[coordinator-history] failed to load visual page attachment', {
        teamId,
        ref,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return out;
}

function parseToolcallObject(content: unknown): {
  name: string;
  arguments: unknown;
  result: unknown;
  isError: boolean;
} | null {
  let parsed = content;
  if (typeof parsed === 'string') {
    const trimmed = parsed.trim();
    if (!trimmed.startsWith('{')) return null;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as { kind?: unknown; call?: Record<string, unknown> };
  if (obj.kind !== 'toolcall' || !obj.call || typeof obj.call !== 'object') return null;
  if (typeof obj.call.name !== 'string') return null;
  return {
    name: obj.call.name,
    arguments: obj.call.arguments ?? {},
    result: obj.call.result,
    isError: obj.call.isError === true,
  };
}

function formatWorkStepText(content: unknown): string | null {
  const call = parseToolcallObject(content);
  if (call === null) return null;
  const args = JSON.stringify(call.arguments ?? {}).slice(0, TOOL_ARGS_PREVIEW_CHARS);
  const rawResult =
    call.result === undefined
      ? ''
      : typeof call.result === 'string'
        ? call.result
        : JSON.stringify(call.result);
  const label = call.isError ? 'error' : 'result';
  const body =
    rawResult === ''
      ? `tool ${call.name} ${args}`
      : `tool ${call.name} ${args}\n${label}: ${rawResult}`;
  return redactSecrets(body).value as string;
}

function workStepsForRow(
  db: Db,
  threadId: string,
  row: { id: string; role: string; content: unknown; createdAt: number; rowid: number },
): string | null {
  const direct = formatWorkStepText(row.content);
  if (direct !== null) return direct;
  if (row.role !== 'assistant') return null;
  const preceding = db
    .select({ content: chiefMessage.content, role: chiefMessage.role })
    .from(chiefMessage)
    .where(
      and(
        eq(chiefMessage.threadId, threadId),
        or(
          lt(chiefMessage.createdAt, row.createdAt),
          and(eq(chiefMessage.createdAt, row.createdAt), sql`rowid < ${row.rowid}`),
        ),
      ),
    )
    .orderBy(desc(chiefMessage.createdAt), sql`rowid desc`)
    .limit(20)
    .all();
  const steps: string[] = [];
  for (const prev of preceding) {
    const formatted = formatWorkStepText(prev.content);
    if (formatted !== null) {
      steps.unshift(formatted);
      continue;
    }
    break;
  }
  return steps.length === 0 ? null : steps.join('\n\n');
}

export function readHistory(
  db: Db,
  scope: HistoryScope,
  ids: string[] | undefined,
  paging: {
    offset?: number;
    maxChars?: number;
    before?: string;
    limit?: number;
    includeWorkSteps?: boolean;
    workStepsOffset?: number;
    attachmentsDir?: string;
  } = {},
) {
  const offset = pagingInt(paging.offset, 'offset', 0, [0, Number.MAX_SAFE_INTEGER]);
  const maxChars = pagingInt(paging.maxChars, 'maxChars', READ_DEFAULT_CHARS, [1, READ_MAX_CHARS]);
  const workStepsOffset = pagingInt(paging.workStepsOffset, 'workStepsOffset', 0, [
    0,
    Number.MAX_SAFE_INTEGER,
  ]);
  if (ids !== undefined) {
    if (ids.length === 0) throw new HttpError(400, 'invalid params.ids: expected at least one id');
    if (ids.length > READ_MAX_IDS)
      throw new HttpError(400, `invalid params.ids: at most ${READ_MAX_IDS} ids`);
  } else if (paging.before === undefined) {
    throw new HttpError(400, 'invalid params.ids: expected ids or before');
  }
  requireOwnThread(db, scope);
  const reset = latestContextReset(db, scope.threadId);
  const rowFields = {
    id: chiefMessage.id,
    role: chiefMessage.role,
    content: chiefMessage.content,
    createdAt: chiefMessage.createdAt,
    rowid: sql<number>`rowid`,
  };
  let rows: {
    id: string;
    role: string;
    content: unknown;
    createdAt: number;
    rowid: number;
  }[];
  let nextBefore: string | null = null;
  let nextCursor: string | null = null;

  if (ids !== undefined) {
    rows = db
      .select(rowFields)
      .from(chiefMessage)
      .where(and(eq(chiefMessage.threadId, scope.threadId), inArray(chiefMessage.id, ids)))
      .orderBy(asc(chiefMessage.createdAt), sql`rowid asc`)
      .all();
  } else {
    const limit = pagingInt(paging.limit, 'limit', SEARCH_DEFAULT_LIMIT, [1, READ_MAX_IDS]);
    const rawBefore = paging.before;
    if (rawBefore === undefined) {
      throw new HttpError(400, 'invalid params.ids: expected ids or before');
    }
    const decodedCursor = tryDecodeHistoryCursor(rawBefore);
    let anchorId = rawBefore;
    if (decodedCursor !== null) {
      assertValidCursor(decodedCursor, scope, reset);
      anchorId = decodedCursor.anchorId;
    }
    const anchor = db
      .select(rowFields)
      .from(chiefMessage)
      .where(and(eq(chiefMessage.threadId, scope.threadId), eq(chiefMessage.id, anchorId)))
      .get();
    if (anchor === undefined) throw new HttpError(404, `chief message ${anchorId}`);
    const batch = db
      .select(rowFields)
      .from(chiefMessage)
      .where(
        and(
          eq(chiefMessage.threadId, scope.threadId),
          or(
            lt(chiefMessage.createdAt, anchor.createdAt),
            and(eq(chiefMessage.createdAt, anchor.createdAt), sql`rowid < ${anchor.rowid}`),
          ),
        ),
      )
      .orderBy(desc(chiefMessage.createdAt), sql`rowid desc`)
      .limit(limit + 20)
      .all()
      .filter((r) => !isContextResetContent(r.content));
    const hasMore = batch.length > limit;
    rows = batch.slice(0, limit);
    const tailRow = hasMore ? rows.at(-1) : undefined;
    if (tailRow !== undefined) {
      nextBefore = tailRow.id;
      nextCursor = encodeHistoryCursor({
        v: 1,
        threadId: scope.threadId,
        resetMarkerId: reset?.id ?? null,
        anchorId: nextBefore,
      });
    }
  }

  const singleExplicitRead = ids !== undefined && ids.length === 1;
  let budget = READ_CALL_BUDGET_CHARS;
  const messages = rows.map((row) => {
    const baseText = historyMessageText(row.content);
    const htmlPages = htmlAttachmentTexts(db, scope.teamId, paging.attachmentsDir, row.content);
    const fullText =
      singleExplicitRead && htmlPages.length > 0
        ? [baseText, ...htmlPages.map((p) => p.formattedText)].filter(Boolean).join('\n\n')
        : baseText;
    const content = fullText.slice(offset, offset + Math.min(maxChars, budget));
    budget -= content.length;
    const end = offset + content.length;
    const beforeReset = isRowBeforeReset(row, reset);
    let workStepsField:
      | {
          workSteps: string;
          workStepsOffset: number;
          nextWorkStepsOffset: number | null;
        }
      | undefined;
    if (paging.includeWorkSteps === true) {
      const stepsRaw = workStepsForRow(db, scope.threadId, row);
      if (stepsRaw !== null) {
        const pageLen = Math.min(maxChars, WORK_STEPS_PAGE_CHARS);
        const slice = stepsRaw.slice(workStepsOffset, workStepsOffset + pageLen);
        const nextWsEnd = workStepsOffset + slice.length;
        workStepsField = {
          workSteps: slice,
          workStepsOffset,
          nextWorkStepsOffset: nextWsEnd < stepsRaw.length ? nextWsEnd : null,
        };
      }
    }
    return {
      id: row.id,
      role: row.role,
      content,
      createdAt: row.createdAt,
      totalChars: fullText.length,
      nextOffset: end < fullText.length ? end : null,
      ...(beforeReset ? { beforeReset: true as const } : {}),
      ...(!singleExplicitRead && htmlPages.length > 0
        ? {
            page: `Visual page (${htmlPages.map((p) => p.fileName).join(', ')}): read ids ["${row.id}"] alone to extract text`,
          }
        : {}),
      ...(workStepsField ?? {}),
    };
  });

  return {
    trust: HISTORY_TRUST,
    messages,
    ...(ids === undefined ? { nextBefore, nextCursor } : {}),
  };
}

export function previousMarkerAt(db: Db, threadId: string, before: number): number | null {
  let cursor: { createdAt: number; rowid: number } | undefined;
  for (;;) {
    const rows = db
      .select({
        content: chiefMessage.content,
        createdAt: chiefMessage.createdAt,
        rowid: sql<number>`rowid`,
      })
      .from(chiefMessage)
      .where(
        and(
          eq(chiefMessage.threadId, threadId),
          eq(chiefMessage.role, 'system'),
          lt(chiefMessage.createdAt, cursor?.createdAt ?? before),
          cursor === undefined
            ? undefined
            : or(
                lt(chiefMessage.createdAt, cursor.createdAt),
                and(eq(chiefMessage.createdAt, cursor.createdAt), sql`rowid < ${cursor.rowid}`),
              ),
        ),
      )
      .orderBy(desc(chiefMessage.createdAt), sql`rowid desc`)
      .limit(200)
      .all();
    for (const row of rows) {
      const marker = compactionMarkerOf(row.content);
      if (marker !== null) return marker.boundaryAt ?? row.createdAt;
    }
    const last = rows.at(-1);
    if (rows.length < 200 || last === undefined) return null;
    cursor = last;
  }
}

export const MAIN_CHANNEL = 'main';

export function isMainChannel(db: Db, teamId: string, channel: string): boolean {
  if (channel === MAIN_CHANNEL) return true;
  if (channel.trim().toLowerCase() !== MAIN_CHANNEL) return false;
  return !db
    .select({ name: project.name })
    .from(project)
    .where(and(listedProjects(teamId), isNull(project.archivedAt)))
    .all()
    .some((row) => row.name.trim().toLowerCase() === MAIN_CHANNEL);
}

export async function channelMessages(
  db: Db,
  scope: HistoryScope,
  input: { channel: string; query?: string; limit?: number; before?: string },
) {
  requireOwnThread(db, scope);
  const own = db
    .select({ chiefId: chiefThread.chiefId, projectId: chiefThread.projectId })
    .from(chiefThread)
    .where(eq(chiefThread.id, scope.threadId))
    .get();
  if (!own) throw new HttpError(404, `chief thread ${scope.threadId}`);
  const projectId = isMainChannel(db, scope.teamId, input.channel) ? null : input.channel;
  if (projectId === (own.projectId ?? null))
    throw new HttpError(
      400,
      'invalid params.channel: that is this channel; use search_history or read_history',
    );
  const target = db
    .select({ id: chiefThread.id })
    .from(chiefThread)
    .where(
      and(
        eq(chiefThread.chiefId, own.chiefId),
        eq(chiefThread.userId, scope.userId),
        notChiefSideThread(own.chiefId),
        isNull(chiefThread.archivedAt),
        projectId === null ? isNull(chiefThread.projectId) : eq(chiefThread.projectId, projectId),
      ),
    )
    .get();
  if (!target) return { trust: HISTORY_TRUST, channel: input.channel, opened: false, messages: [] };
  const targetScope = { ...scope, threadId: target.id };
  if (input.query !== undefined && input.query.trim() !== '') {
    const found = await searchHistory(db, targetScope, {
      query: input.query,
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
      ...(input.before !== undefined ? { before: input.before } : {}),
    });
    return { channel: input.channel, opened: true, ...found };
  }
  return {
    trust: HISTORY_TRUST,
    channel: input.channel,
    opened: true,
    ...readConversationPage(db, target.id, input.before),
  };
}
