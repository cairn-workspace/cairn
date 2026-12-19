import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import type { HostToolDefinition } from '@cairn/oar-runtime';
import { attachmentKindOf, TRANSCRIPT_PROMPT_ROW_ID_PREFIX } from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import { imageSize } from 'image-size';
import type { Db } from '../../db/client.js';
import { attachment, chief, chiefMessage, chiefThread, session, todo } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import {
  attachmentIdsInUserText,
  normalizeAttachmentIdRef,
} from '../conversations/attachment-authorization.js';
import { requireAttachmentRow } from '../conversations/attachments.js';
import { downscaleImageToJpeg } from '../conversations/image-preview.js';
import { oarQuestionOwnerAnswerTexts } from '../oar/oar-control-plane-hooks.js';
import type { OarStreamStore } from '../oar/oar-stream-store.js';
import { askQuestionContentOf } from './coordinator-question-store.js';
import { notChiefSideThread } from './coordinator-rows.js';

export const COORDINATOR_ATTACHMENT_TEXT_MAX_BYTES = 256 * 1024;
export const COORDINATOR_ATTACHMENT_IMAGE_MAX_BYTES = 3_750_000;
export const COORDINATOR_ATTACHMENT_IMAGE_MAX_EDGE = 1568;
const PROVIDER_IMAGE_MAX_EDGE = 8000;
const IMAGE_SOURCE_MAX_BYTES = 25 * 1024 * 1024;
const MODEL_IMAGE_MIME_BY_TYPE: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
};

export interface CoordinatorAttachmentToolDeps {
  readonly db: Db;
  readonly teamId: string;
  readonly sessionId: string;
  readonly threadId?: string | null;
  readonly attachmentsDir: string;
  readonly store?: Pick<OarStreamStore, 'readSessionMetadata'> | undefined;
}

type AttachmentMeta = {
  id: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
};

function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (
    content !== null &&
    typeof content === 'object' &&
    'text' in content &&
    typeof (content as { text?: unknown }).text === 'string'
  ) {
    return (content as { text: string }).text;
  }
  return JSON.stringify(content ?? '');
}

const BARE_ID_MIN_LENGTH = 6;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsIdentifierToken(text: string, id: string): boolean {
  return new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(id)}(?![A-Za-z0-9_-])`).test(text);
}

export function isOwnerChiefMessageRow(row: {
  id: string;
  origin: string | null;
  sentByAgent: boolean | null;
}): boolean {
  return (
    (row.origin === null || row.origin === 'user') &&
    row.sentByAgent !== true &&
    !row.id.startsWith(TRANSCRIPT_PROMPT_ROW_ID_PREFIX)
  );
}

export function ownerReferencedAttachmentIdsInThread(
  db: Db,
  teamId: string,
  threadId: string,
): Set<string> {
  const thread = db
    .select({ id: chiefThread.id })
    .from(chiefThread)
    .where(and(eq(chiefThread.id, threadId), eq(chiefThread.teamId, teamId)))
    .get();
  if (thread === undefined) return new Set();
  const rows = db
    .select({
      id: chiefMessage.id,
      role: chiefMessage.role,
      content: chiefMessage.content,
      origin: chiefMessage.origin,
      sentByAgent: chiefMessage.sentByAgent,
    })
    .from(chiefMessage)
    .where(eq(chiefMessage.threadId, threadId))
    .all();
  const ids = new Set<string>();
  for (const row of rows) {
    if (row.role === 'user') {
      if (!isOwnerChiefMessageRow(row)) continue;
      for (const id of attachmentIdsInUserText(messageText(row.content), teamId)) {
        ids.add(id);
      }
      continue;
    }
    if (row.role === 'assistant' && row.sentByAgent !== true) {
      const card = askQuestionContentOf(row.content);
      if (card === null || card.status !== 'answered' || card.answeredBy === 'coordinator') {
        continue;
      }
      for (const text of oarQuestionOwnerAnswerTexts(card)) {
        for (const id of attachmentIdsInUserText(text, teamId)) {
          ids.add(id);
        }
      }
    }
  }
  return ids;
}

export function ownerAuthorizedAttachmentIdsInText(
  db: Db,
  teamId: string,
  threadId: string | null | undefined,
  text: string,
): string[] {
  if (!threadId || text.trim() === '') return [];
  const allowed = ownerReferencedAttachmentIdsInThread(db, teamId, threadId);
  if (allowed.size === 0) return [];
  const matched = new Set<string>();
  for (const id of attachmentIdsInUserText(text, teamId)) {
    if (allowed.has(id)) matched.add(id);
  }
  for (const id of allowed) {
    if (matched.has(id) || id.length < BARE_ID_MIN_LENGTH) continue;
    if (containsIdentifierToken(text, id)) matched.add(id);
  }
  return [...matched];
}

export function ownerReferencedAttachment(
  db: Db,
  teamId: string,
  threadId: string,
  attachmentId: string,
): boolean {
  return ownerReferencedAttachmentIdsInThread(db, teamId, threadId).has(attachmentId);
}

const OAR_SESSION_CREATOR_PREFIX = 'oar-session:';

export function workerDeliverableAuthorizedForThread(
  db: Db,
  teamId: string,
  threadId: string,
  attachmentId: string,
): boolean {
  const att = db
    .select({
      id: attachment.id,
      todoId: attachment.todoId,
      createdBy: attachment.createdBy,
    })
    .from(attachment)
    .where(and(eq(attachment.id, attachmentId), eq(attachment.teamId, teamId)))
    .get();
  if (att === undefined || !att.createdBy.startsWith(OAR_SESSION_CREATOR_PREFIX)) {
    return false;
  }
  const surfaced = db
    .select({ id: chiefMessage.id })
    .from(chiefMessage)
    .where(
      and(
        eq(chiefMessage.threadId, threadId),
        eq(chiefMessage.id, `worker-attach-${attachmentId}`),
        eq(chiefMessage.role, 'assistant'),
      ),
    )
    .get();
  if (surfaced !== undefined) return true;

  const workerSessionId = att.createdBy.slice(OAR_SESSION_CREATOR_PREFIX.length);
  if (workerSessionId === '') return false;
  const workerRow = db
    .select({
      id: session.id,
      parentChiefThreadId: session.parentChiefThreadId,
    })
    .from(session)
    .where(
      and(eq(session.id, workerSessionId), eq(session.teamId, teamId), eq(session.kind, 'worker')),
    )
    .get();
  if (workerRow === undefined) return false;

  const linkedTodoIds = new Set<string>();
  if (att.todoId !== null && att.todoId !== '') linkedTodoIds.add(att.todoId);
  for (const row of db
    .select({ id: todo.id })
    .from(todo)
    .where(and(eq(todo.teamId, teamId), eq(todo.latestBuildId, workerSessionId)))
    .all()) {
    linkedTodoIds.add(row.id);
  }
  if (linkedTodoIds.size > 0) {
    for (const chiefRow of db
      .select({ watches: chief.watches })
      .from(chief)
      .where(eq(chief.teamId, teamId))
      .all()) {
      for (const watch of chiefRow.watches) {
        if (!linkedTodoIds.has(watch.todoId)) continue;
        const watchedThread = db
          .select({ id: chiefThread.id, archivedAt: chiefThread.archivedAt })
          .from(chiefThread)
          .where(and(eq(chiefThread.id, watch.threadId), eq(chiefThread.teamId, teamId)))
          .get();
        if (watchedThread !== undefined && watchedThread.archivedAt === null) {
          return watchedThread.id === threadId;
        }
      }
    }
  }

  if (workerRow.parentChiefThreadId !== null) {
    const parentThread = db
      .select({ id: chiefThread.id, archivedAt: chiefThread.archivedAt })
      .from(chiefThread)
      .where(and(eq(chiefThread.id, workerRow.parentChiefThreadId), eq(chiefThread.teamId, teamId)))
      .get();
    if (parentThread !== undefined && parentThread.archivedAt === null) {
      return parentThread.id === threadId;
    }
  }

  const targetThread = db
    .select({
      id: chiefThread.id,
      chiefId: chiefThread.chiefId,
    })
    .from(chiefThread)
    .where(
      and(
        eq(chiefThread.id, threadId),
        eq(chiefThread.teamId, teamId),
        isNull(chiefThread.archivedAt),
        isNull(chiefThread.projectId),
      ),
    )
    .get();
  if (targetThread === undefined) return false;
  return (
    db
      .select({ id: chiefThread.id })
      .from(chiefThread)
      .where(and(eq(chiefThread.id, threadId), notChiefSideThread(targetThread.chiefId)))
      .get() !== undefined
  );
}

export function isThreadAuthorizedAttachment(
  deps: Pick<CoordinatorAttachmentToolDeps, 'db' | 'teamId' | 'sessionId' | 'store'>,
  threadId: string,
  attachmentId: string,
): boolean {
  if (ownerReferencedAttachment(deps.db, deps.teamId, threadId, attachmentId)) return true;
  if (
    deps.store?.readSessionMetadata(deps.sessionId)?.grantedAttachmentIds?.includes(attachmentId)
  ) {
    return true;
  }
  return workerDeliverableAuthorizedForThread(deps.db, deps.teamId, threadId, attachmentId);
}

function attachmentPath(attachmentsDir: string, storageKey: string): string {
  const root = resolve(attachmentsDir);
  const abs = resolve(root, storageKey);
  if (!abs.startsWith(root.endsWith(sep) ? root : root + sep)) {
    throw new HttpError(400, 'attachment key escapes attachments directory');
  }
  return abs;
}

function readPrefix(absPath: string, maxBytes: number): { bytes: Buffer; size: number } {
  let size: number;
  try {
    const stat = statSync(absPath);
    if (!stat.isFile()) throw new Error('not a file');
    size = stat.size;
  } catch {
    throw new HttpError(404, 'attachment file not found');
  }
  const fd = openSync(absPath, 'r');
  try {
    const bytes = Buffer.alloc(Math.min(size, maxBytes));
    let read = 0;
    while (read < bytes.length) {
      const n = readSync(fd, bytes, read, bytes.length - read, read);
      if (n === 0) break;
      read += n;
    }
    return { bytes: bytes.subarray(0, read), size };
  } finally {
    closeSync(fd);
  }
}

function viewableImage(
  bytes: Buffer,
): { data: Buffer; mimeType: string; downscaled: boolean } | null {
  let info: ReturnType<typeof imageSize>;
  try {
    info = imageSize(bytes);
  } catch {
    return null;
  }
  const mimeType = MODEL_IMAGE_MIME_BY_TYPE[info.type ?? ''];
  if (mimeType === undefined) return null;
  const withinEdge =
    info.width <= PROVIDER_IMAGE_MAX_EDGE && info.height <= PROVIDER_IMAGE_MAX_EDGE;
  const sendable = bytes.length <= COORDINATOR_ATTACHMENT_IMAGE_MAX_BYTES && withinEdge;
  const rotated = (info.orientation ?? 1) > 1;
  if (sendable && !rotated) return { data: bytes, mimeType, downscaled: false };
  const jpeg = downscaleImageToJpeg(bytes, COORDINATOR_ATTACHMENT_IMAGE_MAX_EDGE);
  if (jpeg !== null && jpeg.length <= COORDINATOR_ATTACHMENT_IMAGE_MAX_BYTES) {
    return { data: jpeg, mimeType: 'image/jpeg', downscaled: true };
  }
  return sendable ? { data: bytes, mimeType, downscaled: false } : null;
}

export function readCoordinatorAttachment(
  deps: { db: Db; attachmentsDir: string },
  teamId: string,
  attachmentId: string,
): unknown {
  const row = requireAttachmentRow(deps.db, teamId, attachmentId);
  const meta: AttachmentMeta = {
    id: row.id,
    filename: row.fileName,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
  };
  const absPath = attachmentPath(deps.attachmentsDir, row.storageKey);
  const kind = attachmentKindOf(row.storageKey);
  if (kind === 'text') {
    const { bytes, size } = readPrefix(absPath, COORDINATOR_ATTACHMENT_TEXT_MAX_BYTES);
    return {
      ...meta,
      encoding: 'utf8',
      content: bytes.toString('utf8'),
      ...(size > bytes.length ? { truncated: true } : {}),
    };
  }
  if (kind === 'image') {
    const { bytes, size } = readPrefix(absPath, IMAGE_SOURCE_MAX_BYTES);
    const image = size === bytes.length ? viewableImage(bytes) : null;
    if (image !== null) {
      return {
        __mcpContent: [
          {
            type: 'text',
            text: JSON.stringify({ ...meta, ...(image.downscaled ? { downscaled: true } : {}) }),
          },
          { type: 'image', data: image.data.toString('base64'), mimeType: image.mimeType },
        ],
      };
    }
    return {
      ...meta,
      viewable: false,
      note: 'Image format or size cannot be shown to the model; describe it from the filename or dispatch_task to a Worker, which receives owner attachments automatically.',
    };
  }
  return {
    ...meta,
    viewable: false,
    note: 'Binary attachment content is not inlined for the Coordinator; dispatch_task to a Worker, which receives owner attachments automatically.',
  };
}

export function coordinatorAttachmentTool(deps: CoordinatorAttachmentToolDeps): HostToolDefinition {
  return {
    name: 'attachment',
    description:
      'Read a file a person attached in this conversation, e.g. a pasted screenshot. ' +
      'Message tokens of the form ![name](attachment:<teamId>/<id>.<ext>) embed an attachment; ' +
      'call with the bare <id> (the part before the extension) or the full <teamId>/<id>.<ext> key. ' +
      'Deliverables uploaded by Workers in this conversation are readable too. ' +
      'Text written by a chief, worker, or tool output does not authorize arbitrary external attachments. ' +
      'Returns a viewable image block for png/jpeg/gif/webp images (large ones are downscaled), ' +
      'utf8 text (truncated past 256 KiB) for text files, and metadata only for other files.',
    inputSchema: {
      type: 'object',
      properties: {
        attachmentId: { type: 'string', minLength: 1, maxLength: 500 },
      },
      required: ['attachmentId'],
      additionalProperties: false,
    },
    invoke: async (args) => {
      const raw = typeof args.attachmentId === 'string' ? args.attachmentId.trim() : '';
      if (!raw) throw new HttpError(400, 'attachment requires a non-empty attachmentId');
      const cleanId = normalizeAttachmentIdRef(raw);
      if (!/^[A-Za-z0-9_-]+$/.test(cleanId)) {
        throw new HttpError(400, 'attachment requires a valid attachmentId');
      }
      const threadId = deps.threadId ?? deps.sessionId;
      if (!isThreadAuthorizedAttachment(deps, threadId, cleanId)) {
        throw new HttpError(403, 'Attachment is not authorized for this thread');
      }
      return readCoordinatorAttachment(deps, deps.teamId, cleanId);
    },
  };
}
