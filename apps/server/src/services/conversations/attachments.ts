import {
  closeSync,
  constants,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  writeSync,
} from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import {
  ATTACHMENT_MAX_BYTES,
  attachmentExtOf,
  attachmentKindOf,
  isValidFileName,
  resolveAttachmentMime,
} from '@cairn/shared';
import { and, eq, or } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { attachment } from '../../db/schema.js';
import type { AttachmentGrantPayload } from '../../lib/attachments-token.js';
import {
  ATTACHMENT_GRANT_TTL_MS,
  AttachmentGrantError,
  signAttachmentGrant,
  verifyAttachmentGrant,
} from '../../lib/attachments-token.js';
import { HttpError } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import type { KeySecretBox } from '../../lib/secret-box.js';
import { TEAM_ATTACHMENTS_QUOTA_BYTES, teamAttachmentBytes } from './attachment-gc.js';

const MAX_BYTES = ATTACHMENT_MAX_BYTES;

export { attachmentExtOf as extOf, isValidFileName } from '@cairn/shared';

export interface GrantInput {
  fileName: string;
  mimeType: string;
  size: number;
  scope: 'spec' | 'message';
}

export interface GrantOutput {
  uploadUrl: string;
  grant: string;
  key: string;
  attachmentId: string;
}

export interface AttachmentDeps {
  db: Db;
  secretBox: KeySecretBox;
  attachmentsDir: string;
  userId: string;
  teamId: string;
}

export function validateAttachmentUpload(
  deps: Pick<AttachmentDeps, 'db' | 'teamId'>,
  input: Pick<GrantInput, 'fileName' | 'mimeType' | 'size'>,
): void {
  if (!isValidFileName(input.fileName)) {
    throw new HttpError(400, `invalid fileName: ${JSON.stringify(input.fileName)}`);
  }
  if (!Number.isInteger(input.size) || input.size < 0 || input.size > MAX_BYTES) {
    throw new HttpError(400, `invalid size: must be 0..${MAX_BYTES}`);
  }
  if (resolveAttachmentMime(input.fileName, input.mimeType) === null) {
    throw new HttpError(
      400,
      `file extension not allowed: ${attachmentExtOf(input.fileName) || '(none)'}`,
    );
  }
  const usedBytes = teamAttachmentBytes(deps.db, deps.teamId);
  if (usedBytes + input.size > TEAM_ATTACHMENTS_QUOTA_BYTES) {
    throw new HttpError(
      400,
      `team attachment quota exceeded: ${usedBytes} + ${input.size} > ${TEAM_ATTACHMENTS_QUOTA_BYTES}`,
    );
  }
}

export function grantUpload(deps: AttachmentDeps, input: GrantInput): GrantOutput {
  validateAttachmentUpload(deps, input);
  const ext = attachmentExtOf(input.fileName);
  const mimeType = resolveAttachmentMime(input.fileName, input.mimeType) ?? '';
  const id = newRecordId();
  const storageKey = `${deps.teamId}/${id}.${ext}`;
  const now = nowMs();
  const grantId = newRecordId();
  const payload: AttachmentGrantPayload = {
    attachmentId: id,
    teamId: deps.teamId,
    grantId,
    key: storageKey,
    sizeBytes: input.size,
    mimeType,
    scope: input.scope,
    exp: now + ATTACHMENT_GRANT_TTL_MS,
  };
  deps.db
    .insert(attachment)
    .values({
      id,
      teamId: deps.teamId,
      createdBy: deps.userId,
      fileName: input.fileName,
      mimeType,
      sizeBytes: input.size,
      storageKey,
      grantId,
      scope: input.scope,
      status: 'pending',
      createdAt: now,
    })
    .run();
  const token = signAttachmentGrant(deps.secretBox, payload);
  return {
    uploadUrl: '/api/uploads',
    grant: token,
    key: storageKey,
    attachmentId: id,
  };
}

export interface UploadInput {
  grant: string;
  fileBytes: Uint8Array;
  fileMimeType: string;
  fileName: string;
}

export interface UploadOutput {
  id: string;
  key: string;
  sizeBytes: number;
}

export function uploadFile(deps: AttachmentDeps, input: UploadInput): UploadOutput {
  let payload: AttachmentGrantPayload;
  try {
    payload = verifyAttachmentGrant(deps.secretBox, input.grant);
  } catch (err) {
    if (err instanceof AttachmentGrantError) {
      throw new HttpError(err.status, err.message);
    }
    throw err;
  }
  if (payload.teamId !== deps.teamId) {
    throw new HttpError(401, 'grant team mismatch');
  }
  const uploadedMime = resolveAttachmentMime(input.fileName, input.fileMimeType);
  if (uploadedMime === null) {
    throw new HttpError(
      400,
      `file extension not allowed: ${attachmentExtOf(input.fileName) || '(none)'}`,
    );
  }
  if (
    !Number.isInteger(payload.sizeBytes) ||
    payload.sizeBytes < 0 ||
    payload.sizeBytes > MAX_BYTES ||
    input.fileBytes.byteLength > MAX_BYTES
  ) {
    throw new HttpError(400, `invalid size: must be 0..${MAX_BYTES}`);
  }
  if (input.fileBytes.byteLength !== payload.sizeBytes) {
    throw new HttpError(
      409,
      `uploaded size ${input.fileBytes.byteLength} ≠ grant ${payload.sizeBytes}`,
    );
  }
  if (uploadedMime !== payload.mimeType) {
    throw new HttpError(409, `uploaded mime ${uploadedMime} ≠ grant ${payload.mimeType}`);
  }
  const grantExt = payload.key.split('.').pop() ?? '';
  const fileExt = attachmentExtOf(input.fileName);
  if (fileExt !== '' && grantExt !== fileExt) {
    throw new HttpError(409, `uploaded ext ${fileExt} ≠ grant ${grantExt}`);
  }
  const row = deps.db
    .select()
    .from(attachment)
    .where(
      and(
        eq(attachment.id, payload.attachmentId),
        eq(attachment.teamId, deps.teamId),
        eq(attachment.status, 'pending'),
      ),
    )
    .get();
  if (!row) {
    throw new HttpError(409, 'attachment grant pending row missing or already consumed');
  }
  if (
    row.grantId !== payload.grantId ||
    row.storageKey !== payload.key ||
    row.sizeBytes !== payload.sizeBytes ||
    row.mimeType !== payload.mimeType ||
    row.scope !== payload.scope
  ) {
    throw new HttpError(409, 'attachment grant payload does not match pending row');
  }
  const usedBytes = teamAttachmentBytes(deps.db, deps.teamId);
  if (usedBytes - row.sizeBytes + payload.sizeBytes > TEAM_ATTACHMENTS_QUOTA_BYTES) {
    throw new HttpError(
      400,
      `team attachment quota exceeded: ${usedBytes - row.sizeBytes} + ${payload.sizeBytes} > ${TEAM_ATTACHMENTS_QUOTA_BYTES}`,
    );
  }
  writeAttachmentFile(deps.attachmentsDir, payload.key, input.fileBytes);
  const updated = deps.db
    .update(attachment)
    .set({ status: 'ready' })
    .where(
      and(
        eq(attachment.id, payload.attachmentId),
        eq(attachment.grantId, payload.grantId),
        eq(attachment.status, 'pending'),
      ),
    )
    .run();
  if (updated.changes !== 1) {
    throw new HttpError(409, 'attachment grant already consumed or missing');
  }
  return {
    id: payload.attachmentId,
    key: payload.key,
    sizeBytes: input.fileBytes.byteLength,
  };
}

export function writeAttachmentFile(
  attachmentsDir: string,
  key: string,
  fileBytes: Uint8Array,
): void {
  const fullPath = containedAttachmentPath(attachmentsDir, key);
  const openFlags =
    constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW;
  let fd: number;
  try {
    fd = openSync(fullPath, openFlags, 0o600);
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ELOOP') {
      throw new HttpError(400, 'attachment key escapes attachments directory');
    }
    throw err;
  }
  try {
    writeSync(fd, Buffer.from(fileBytes));
  } finally {
    closeSync(fd);
  }
}

export function containedAttachmentPath(attachmentsDir: string, key: string): string {
  const attachmentsRoot = resolve(attachmentsDir);
  const fullPath = resolve(attachmentsDir, key);
  const rootPrefix = attachmentsRoot.endsWith(sep) ? attachmentsRoot : attachmentsRoot + sep;
  if (fullPath !== attachmentsRoot && !fullPath.startsWith(rootPrefix)) {
    throw new HttpError(400, 'attachment key escapes attachments directory');
  }
  const parentDir = dirname(fullPath);
  mkdirSync(parentDir, { recursive: true });
  const realRoot = realpathSync(attachmentsDir);
  const realParent = realpathSync(parentDir);
  const realPrefix = realRoot.endsWith(sep) ? realRoot : realRoot + sep;
  if (realParent !== realRoot && !realParent.startsWith(realPrefix)) {
    throw new HttpError(400, 'attachment key escapes attachments directory');
  }
  return fullPath;
}

export interface AttachmentRow {
  id: string;
  teamId: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  storageKey: string;
  scope: 'spec' | 'message' | 'deliverable' | 'design';
  status: 'pending' | 'received' | 'ready' | 'failed';
  createdAt: number;
}

export function resolveToolAttachmentId(db: Db, teamId: string, reference: string): string {
  const row = db
    .select({ id: attachment.id })
    .from(attachment)
    .where(
      and(
        eq(attachment.teamId, teamId),
        or(eq(attachment.id, reference), eq(attachment.storageKey, reference)),
      ),
    )
    .get();
  if (!row) throw new HttpError(404, `attachment ${reference}`);
  return row.id;
}

export function requireAttachmentRow(db: Db, teamId: string, attachmentId: string): AttachmentRow {
  const row = db
    .select()
    .from(attachment)
    .where(and(eq(attachment.id, attachmentId), eq(attachment.teamId, teamId)))
    .get();
  if (!row) throw new HttpError(404, `attachment ${attachmentId}`);
  if (row.status !== 'ready') {
    throw new HttpError(409, `attachment ${attachmentId} not ready (${row.status})`);
  }
  return row;
}

export function readAttachment(
  deps: AttachmentDeps,
  attachmentId: string,
): { row: AttachmentRow; absPath: string } {
  const row = requireAttachmentRow(deps.db, deps.teamId, attachmentId);
  return { row, absPath: join(deps.attachmentsDir, row.storageKey) };
}

export function readAttachmentMeta(
  deps: { db: Db; attachmentsDir: string },
  teamId: string,
  attachmentId: string,
): {
  id: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  encoding: 'utf8' | 'base64';
  content: string;
} {
  const row = requireAttachmentRow(deps.db, teamId, attachmentId);
  const bytes = readFileSync(join(deps.attachmentsDir, row.storageKey));
  const isText = attachmentKindOf(row.storageKey) === 'text';
  return {
    id: row.id,
    fileName: row.fileName,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    encoding: isText ? 'utf8' : 'base64',
    content: isText ? bytes.toString('utf8') : bytes.toString('base64'),
  };
}
