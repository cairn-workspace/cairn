import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  ATTACHMENT_MAX_BYTES,
  formatAttachmentToken,
  inlineImageMimeOfBytes,
  isArtifactName,
  isImageAttachmentExt,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import {
  attachment,
  chiefMessage,
  type chiefThread,
  message,
  session,
  type todo,
} from '../db/schema.js';
import { HttpError } from '../lib/errors.js';
import { newRecordId, nowMs } from '../lib/ids.js';
import { recordDesignVersion } from './artifact-versions.js';
import { extOf, validateAttachmentUpload, writeAttachmentFile } from './attachments.js';
import { type MachineDeps, upsertChiefRow, upsertMessage } from './machine-deps.js';
import { stepScopeProjectId } from './picked-project.js';

const BINARY_MIME_BY_EXT: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
};

const BINARY_KIND_BY_EXT: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'avif',
  pdf: 'pdf',
  docx: 'zip',
  xlsx: 'zip',
  pptx: 'zip',
  mp4: 'isobmff',
  mov: 'isobmff',
  webm: 'ebml',
};

/**
 * The turn fields attachment writes need. The dropped `step` table no longer backs this row; callers
 * pass the same-shaped row the coordinator runtime still exposes.
 */
type TurnRow = {
  id: string;
  buildId: string;
  status: string;
  scopeProjectId: string | null;
  prompt: string | null;
};

function binaryKindOfBytes(bytes: Buffer): string | null {
  const image = inlineImageMimeOfBytes(bytes);
  if (image !== null) return image;
  if (bytes.subarray(0, 5).toString('latin1') === '%PDF-') return 'pdf';
  if (bytes.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) return 'zip';
  if (bytes.length >= 12 && bytes.subarray(4, 8).toString('latin1') === 'ftyp') {
    const brands = bytes.subarray(8, Math.min(bytes.length, 32)).toString('latin1');
    return brands.includes('avif') || brands.includes('avis') ? 'avif' : 'isobmff';
  }
  if (bytes.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) return 'ebml';
  return null;
}

export function attachmentMime(fileName: string, bytes: Buffer): string {
  const ext = extOf(fileName);
  if (
    isImageAttachmentExt(ext) &&
    !['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'avif'].includes(ext)
  ) {
    throw new HttpError(400, 'attach_file image type is not allowed; use PNG, JPEG, GIF, or WebP');
  }
  const detected = binaryKindOfBytes(bytes);
  if (detected !== null) {
    const mime = BINARY_MIME_BY_EXT[ext];
    if (mime === undefined || BINARY_KIND_BY_EXT[ext] !== detected)
      throw new HttpError(400, 'attach_file content does not match its file extension');
    return mime;
  }
  if ((isImageAttachmentExt(ext) && ext !== 'svg') || ext in BINARY_MIME_BY_EXT) {
    throw new HttpError(400, 'attach_file content does not match its file extension');
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new HttpError(
      400,
      'attach_file requires a supported image, PDF, Office document, video, or UTF-8 text file',
    );
  }
  for (const char of text) {
    const code = char.charCodeAt(0);
    if (code < 32 && code !== 9 && code !== 10 && code !== 13) {
      throw new HttpError(400, 'attach_file text contains binary control characters');
    }
  }
  if (ext === 'svg') {
    if (
      !/<svg[\s>]/i.test(text) ||
      /<(?:script|foreignObject|iframe|object|embed)\b/i.test(text) ||
      /\bon[a-z]+\s*=/i.test(text) ||
      /javascript\s*:/i.test(text)
    ) {
      throw new HttpError(400, 'attach_file SVG must be static without scripts or event handlers');
    }
    return 'image/svg+xml';
  }
  if (ext === 'json') {
    try {
      JSON.parse(text);
    } catch {
      throw new HttpError(400, 'attach_file requires valid JSON content');
    }
    return 'application/json';
  }
  return ext === 'xml' ? 'application/xml' : 'text/plain';
}

export function attachWorkerFile(
  deps: MachineDeps,
  stepRow: TurnRow,
  todoRow: typeof todo.$inferSelect,
  params: Record<string, unknown>,
): string {
  if (stepRow.status !== 'claimed') throw new HttpError(409, 'attach_file requires a claimed step');
  if (typeof params.fileName !== 'string' || typeof params.contentBase64 !== 'string') {
    throw new HttpError(400, 'attach_file requires a file prepared inside the step worktree');
  }
  if (
    params.caption !== undefined &&
    (typeof params.caption !== 'string' || params.caption.length > 2000)
  ) {
    throw new HttpError(400, 'attach_file caption must be a string of at most 2000 characters');
  }
  const fileName = params.fileName;
  const encoded = params.contentBase64;
  if (encoded.length > 4 * Math.ceil(ATTACHMENT_MAX_BYTES / 3)) {
    throw new HttpError(400, 'attach_file exceeds the 10 MiB attachment cap');
  }
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length <= 0 || bytes.length > ATTACHMENT_MAX_BYTES)
    throw new HttpError(400, 'attach_file size must be 1 byte to the 10 MiB attachment cap');
  if (bytes.toString('base64') !== encoded)
    throw new HttpError(400, 'attach_file content must be valid base64');
  const mimeType = attachmentMime(fileName, bytes);
  validateAttachmentUpload(
    { db: deps.db, teamId: todoRow.teamId },
    {
      fileName,
      mimeType,
      size: bytes.length,
      scope: 'message',
    },
  );
  const id = newRecordId();
  const key = `${todoRow.teamId}/${id}.${extOf(fileName)}`;
  const caption = (typeof params.caption === 'string' ? params.caption : fileName).replace(
    /[[\]\r\n]/g,
    ' ',
  );
  const token = formatAttachmentToken(caption, key);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const outputId = `attachment-output-${stepRow.id}`;
  const prior = deps.db.select().from(message).where(eq(message.id, outputId)).get();
  writeAttachmentFile(deps.attachmentsDir, key, bytes);
  try {
    deps.db.transaction(() => {
      deps.db
        .insert(attachment)
        .values({
          id,
          teamId: todoRow.teamId,
          todoId: todoRow.id,
          sha256,
          createdBy: `step:${stepRow.id}`,
          fileName,
          mimeType,
          sizeBytes: bytes.length,
          storageKey: key,
          grantId: newRecordId(),
          scope: 'message',
          status: 'ready',
          createdAt: nowMs(),
        })
        .run();
      recordDesignVersion(deps.db, {
        teamId: todoRow.teamId,
        todoId: todoRow.id,
        fileName,
        attachmentId: id,
        sha256,
        createdBy: `step:${stepRow.id}`,
        createdAt: nowMs(),
      });
      upsertMessage(deps, {
        id: outputId,
        conversationId: stepRow.buildId,
        role: 'assistant',
        content: typeof prior?.content === 'string' ? `${prior.content}\n${token}` : token,
        createdAt: prior?.createdAt ?? nowMs(),
      });
    });
  } catch (error) {
    rmSync(join(deps.attachmentsDir, key), { force: true });
    throw error;
  }
  return JSON.stringify({ id, key, token, sha256 });
}

/**
 * OAR worker `attach_file`: writes the attachment against the OAR session (no legacy
 * `step` table), records an Artifacts version for artifact names, and emits the token
 * into the session's transcript so the model and the owner can both see the delivery.
 */
export function attachOarWorkerFile(
  deps: Pick<MachineDeps, 'db' | 'attachmentsDir' | 'convHub'>,
  input: {
    sessionId: string;
    requestId: string;
    todoId?: string | null;
    threadId?: string | null;
    fileName: string;
    caption?: string;
    contentBase64: string;
  },
): { id: string; key: string; token: string; sha256: string } {
  const { sessionId, todoId = null, threadId = null, fileName, contentBase64 } = input;
  if (sessionId.trim() === '') throw new HttpError(400, 'attach_file requires an OAR session');
  if (typeof fileName !== 'string' || typeof contentBase64 !== 'string') {
    throw new HttpError(400, 'attach_file requires a file prepared inside the worktree');
  }
  if (
    input.caption !== undefined &&
    (typeof input.caption !== 'string' || input.caption.length > 2000)
  ) {
    throw new HttpError(400, 'attach_file caption must be a string of at most 2000 characters');
  }
  if (contentBase64.length > 4 * Math.ceil(ATTACHMENT_MAX_BYTES / 3)) {
    throw new HttpError(400, 'attach_file exceeds the 10 MiB attachment cap');
  }
  const bytes = Buffer.from(contentBase64, 'base64');
  if (bytes.length <= 0 || bytes.length > ATTACHMENT_MAX_BYTES)
    throw new HttpError(400, 'attach_file size must be 1 byte to the 10 MiB attachment cap');
  if (bytes.toString('base64') !== contentBase64)
    throw new HttpError(400, 'attach_file content must be valid base64');
  const teamId = oarWorkerTeamId(deps, sessionId);
  const mimeType = attachmentMime(fileName, bytes);
  validateAttachmentUpload(
    { db: deps.db, teamId },
    { fileName, mimeType, size: bytes.length, scope: 'message' },
  );
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const requestHash = createHash('sha256')
    .update(`${sessionId}\0${input.requestId}`)
    .digest('hex')
    .slice(0, 32);
  const id = `oar-${requestHash}`;
  const key = `${teamId}/${id}.${extOf(fileName)}`;
  const caption = (input.caption && input.caption.trim() !== '' ? input.caption : fileName).replace(
    /[[\]\r\n]/g,
    ' ',
  );
  const token = formatAttachmentToken(caption, key);
  const responseFor = (row: typeof attachment.$inferSelect) => ({
    id: row.id,
    key: row.storageKey,
    token: formatAttachmentToken(caption, row.storageKey),
    sha256: row.sha256 ?? sha256,
  });
  const matchesRequest = (row: typeof attachment.$inferSelect) =>
    row.teamId === teamId &&
    row.createdBy === `oar-session:${sessionId}` &&
    row.fileName === fileName &&
    row.sha256 === sha256 &&
    row.storageKey === key;
  const existing = deps.db.select().from(attachment).where(eq(attachment.id, id)).get();
  if (existing !== undefined) {
    if (!matchesRequest(existing)) {
      throw new HttpError(409, 'attachment requestId conflicts with a different upload');
    }
    return responseFor(existing);
  }
  const outputId = `attachment-output-${sessionId}`;
  const prior = deps.db.select().from(message).where(eq(message.id, outputId)).get();
  const now = nowMs();
  writeAttachmentFile(deps.attachmentsDir, key, bytes);
  try {
    const repeated = deps.db.transaction(() => {
      const inserted = deps.db
        .insert(attachment)
        .values({
          id,
          teamId,
          todoId,
          sha256,
          createdBy: `oar-session:${sessionId}`,
          fileName,
          mimeType,
          sizeBytes: bytes.length,
          storageKey: key,
          grantId: newRecordId(),
          scope: 'message',
          status: 'ready',
          createdAt: now,
        })
        .onConflictDoNothing()
        .run();
      if (inserted.changes === 0) {
        const raced = deps.db.select().from(attachment).where(eq(attachment.id, id)).get();
        if (raced === undefined || !matchesRequest(raced)) {
          throw new HttpError(409, 'attachment requestId conflicts with a different upload');
        }
        return responseFor(raced);
      }
      if (isArtifactName(fileName)) {
        recordDesignVersion(deps.db, {
          teamId,
          todoId,
          threadId,
          fileName,
          attachmentId: id,
          sha256,
          createdBy: `oar-session:${sessionId}`,
          createdAt: now,
        });
      }
      upsertMessage(deps, {
        id: outputId,
        conversationId: sessionId,
        role: 'assistant',
        content: typeof prior?.content === 'string' ? `${prior.content}\n${token}` : token,
        createdAt: prior?.createdAt ?? now,
      });
      return null;
    });
    if (repeated !== null) return repeated;
  } catch (error) {
    const raced = deps.db.select().from(attachment).where(eq(attachment.id, id)).get();
    if (raced === undefined || !matchesRequest(raced)) {
      rmSync(join(deps.attachmentsDir, key), { force: true });
    }
    throw error;
  }
  return { id, key, token, sha256 };
}

/**
 * OAR Coordinator `attach_file`: validates and stores an attachment for a Coordinator
 * OAR session and records a thread-scoped Artifact version via `recordDesignVersion`
 * with SHA-256 dedupe (no legacy `step` or `conversation` row required).
 */
export function attachOarCoordinatorFile(
  deps: Pick<MachineDeps, 'db' | 'attachmentsDir'>,
  input: {
    sessionId: string;
    threadId: string;
    fileName: string;
    caption?: string;
    contentBase64: string;
  },
): { id: string; key: string; token: string; sha256: string; versionSeq: number | null } {
  const { sessionId, threadId, fileName, contentBase64 } = input;
  if (sessionId.trim() === '') throw new HttpError(400, 'attach_file requires an OAR session');
  if (threadId.trim() === '') throw new HttpError(400, 'attach_file requires a threadId');
  if (typeof fileName !== 'string' || typeof contentBase64 !== 'string') {
    throw new HttpError(400, 'attach_file requires fileName and contentBase64');
  }
  if (
    input.caption !== undefined &&
    (typeof input.caption !== 'string' || input.caption.length > 2000)
  ) {
    throw new HttpError(400, 'attach_file caption must be a string of at most 2000 characters');
  }
  if (contentBase64.length > 4 * Math.ceil(ATTACHMENT_MAX_BYTES / 3)) {
    throw new HttpError(400, 'attach_file exceeds the 10 MiB attachment cap');
  }
  const bytes = Buffer.from(contentBase64, 'base64');
  if (bytes.length <= 0 || bytes.length > ATTACHMENT_MAX_BYTES) {
    throw new HttpError(400, 'attach_file size must be 1 byte to the 10 MiB attachment cap');
  }
  if (bytes.toString('base64') !== contentBase64) {
    throw new HttpError(400, 'attach_file content must be valid base64');
  }
  const teamId = oarWorkerTeamId(deps, sessionId);
  const mimeType = attachmentMime(fileName, bytes);
  validateAttachmentUpload(
    { db: deps.db, teamId },
    { fileName, mimeType, size: bytes.length, scope: 'message' },
  );
  const id = newRecordId();
  const key = `${teamId}/${id}.${extOf(fileName)}`;
  const caption = (input.caption && input.caption.trim() !== '' ? input.caption : fileName).replace(
    /[[\]\r\n]/g,
    ' ',
  );
  const token = formatAttachmentToken(caption, key);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const now = nowMs();
  let versionSeq: number | null = null;
  writeAttachmentFile(deps.attachmentsDir, key, bytes);
  try {
    deps.db.transaction(() => {
      deps.db
        .insert(attachment)
        .values({
          id,
          teamId,
          todoId: null,
          sha256,
          createdBy: `oar-session:${sessionId}`,
          fileName,
          mimeType,
          sizeBytes: bytes.length,
          storageKey: key,
          grantId: newRecordId(),
          scope: 'message',
          status: 'ready',
          createdAt: now,
        })
        .run();
      if (isArtifactName(fileName)) {
        const version = recordDesignVersion(deps.db, {
          teamId,
          todoId: null,
          threadId,
          fileName,
          attachmentId: id,
          sha256,
          createdBy: `oar-session:${sessionId}`,
          createdAt: now,
        });
        versionSeq = version?.seq ?? null;
      }
    });
  } catch (error) {
    rmSync(join(deps.attachmentsDir, key), { force: true });
    throw error;
  }
  return { id, key, token, sha256, versionSeq };
}

/** Resolve the owning team from the OAR session row, never from client-supplied input. */
function oarWorkerTeamId(deps: Pick<MachineDeps, 'db'>, sessionId: string): string {
  const row = deps.db
    .select({ teamId: session.teamId })
    .from(session)
    .where(eq(session.id, sessionId))
    .get();
  if (row === undefined) throw new HttpError(404, `OAR session ${sessionId}`);
  return row.teamId;
}

export function attachCoordinatorFile(
  deps: MachineDeps,
  stepRow: TurnRow,
  threadRow: typeof chiefThread.$inferSelect,
  input: { fileName: string; caption?: string | undefined; bytes: Buffer },
): { id: string; key: string; token: string; sha256: string } {
  if (stepRow.status !== 'claimed') throw new HttpError(409, 'attach_file requires a claimed turn');
  if (input.caption !== undefined && input.caption.length > 2000) {
    throw new HttpError(400, 'attach_file caption must be a string of at most 2000 characters');
  }
  if (input.bytes.length <= 0) {
    throw new HttpError(400, 'attach_file requires a non-empty file');
  }
  if (input.bytes.length > ATTACHMENT_MAX_BYTES) {
    throw new HttpError(400, 'attach_file exceeds the 10 MiB attachment cap');
  }
  const mimeType = attachmentMime(input.fileName, input.bytes);
  validateAttachmentUpload(
    { db: deps.db, teamId: threadRow.teamId },
    {
      fileName: input.fileName,
      mimeType,
      size: input.bytes.length,
      scope: 'message',
    },
  );
  const id = newRecordId();
  const key = `${threadRow.teamId}/${id}.${extOf(input.fileName)}`;
  const caption = (
    input.caption !== undefined && input.caption.trim() !== '' ? input.caption : input.fileName
  ).replace(/[[\]\r\n]/g, ' ');
  const token = formatAttachmentToken(caption, key);
  const sha256 = createHash('sha256').update(input.bytes).digest('hex');
  const outputId = `attachment-output-${stepRow.id}`;
  const prior = deps.db.select().from(chiefMessage).where(eq(chiefMessage.id, outputId)).get();
  const now = nowMs();
  writeAttachmentFile(deps.attachmentsDir, key, input.bytes);
  try {
    deps.db.transaction(() => {
      deps.db
        .insert(attachment)
        .values({
          id,
          teamId: threadRow.teamId,
          todoId: null,
          sha256,
          createdBy: `step:${stepRow.id}`,
          fileName: input.fileName,
          mimeType,
          sizeBytes: input.bytes.length,
          storageKey: key,
          grantId: newRecordId(),
          scope: 'message',
          status: 'ready',
          createdAt: now,
        })
        .run();
      // Coordinator-delivered docs/pages/images join the same Artifacts version stream as
      // worker deliverables, scoped to the thread that produced them.
      if (isArtifactName(input.fileName)) {
        recordDesignVersion(deps.db, {
          teamId: threadRow.teamId,
          todoId: null,
          threadId: threadRow.id,
          fileName: input.fileName,
          attachmentId: id,
          sha256,
          createdBy: `step:${stepRow.id}`,
          createdAt: now,
        });
      }
      upsertChiefRow(deps, {
        id: outputId,
        threadId: threadRow.id,
        projectId: stepScopeProjectId(stepRow),
        role: 'assistant',
        content: typeof prior?.content === 'string' ? `${prior.content}\n${token}` : token,
        createdAt: prior?.createdAt ?? now,
      });
    });
  } catch (error) {
    rmSync(join(deps.attachmentsDir, key), { force: true });
    throw error;
  }
  return { id, key, token, sha256 };
}
