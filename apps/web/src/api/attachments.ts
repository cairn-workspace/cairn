import { ATTACHMENT_MAX_BYTES, isValidFileName, resolveAttachmentMime } from '@cairn/shared';
import { holdReload } from '../stale-build-reload.js';
import { fetchWithSession } from './auth.js';

export { isValidFileName };

const MAX_BYTES = ATTACHMENT_MAX_BYTES;
const COMPRESSIBLE_IMAGE_MIME = new Set(['image/jpeg', 'image/png', 'image/webp']);
const IMAGE_COMPRESS_MIN_BYTES = 512 * 1024;
const IMAGE_MAX_DIMENSION = 2560;
const JPEG_QUALITY = 0.86;

export async function maybeCompressImageFile(file: File): Promise<File> {
  const type = file.type.toLowerCase();
  if (!COMPRESSIBLE_IMAGE_MIME.has(type) || file.size < IMAGE_COMPRESS_MIN_BYTES) return file;
  if (typeof createImageBitmap !== 'function' || typeof document === 'undefined') return file;
  const bitmap = await createImageBitmap(file).catch(() => null);
  if (bitmap === null) return file;
  try {
    if (bitmap.width <= 0 || bitmap.height <= 0) return file;
    const scale = Math.min(
      1,
      IMAGE_MAX_DIMENSION / bitmap.width,
      IMAGE_MAX_DIMENSION / bitmap.height,
    );
    const targetW = Math.max(1, Math.round(bitmap.width * scale));
    const targetH = Math.max(1, Math.round(bitmap.height * scale));
    if (targetW === bitmap.width && targetH === bitmap.height && file.size < 2 * 1024 * 1024)
      return file;
    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    if (ctx === null) return file;
    ctx.drawImage(bitmap, 0, 0, targetW, targetH);
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, type, type === 'image/png' ? undefined : JPEG_QUALITY),
    );
    if (blob === null || blob.size <= 0 || blob.size >= file.size) return file;
    return new File([blob], file.name, { type, lastModified: file.lastModified });
  } finally {
    bitmap.close();
  }
}

export type AttachmentRejectReason =
  | 'invalid-name'
  | 'size'
  | 'mime'
  | 'quota'
  | 'grant'
  | 'upload';

export class AttachmentError extends Error {
  readonly reason: AttachmentRejectReason;

  constructor(reason: AttachmentRejectReason, message: string) {
    super(message);
    this.name = 'AttachmentError';
    this.reason = reason;
  }
}

export interface AttachFileInput {
  file: File;
  scope: 'spec' | 'message';
}

export interface AttachResult {
  token: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  key: string;
  attachmentId: string;
}

interface GrantResponse {
  uploadUrl: string;
  grant: string;
  key: string;
  attachmentId: string;
}

export function attachFile(input: AttachFileInput): Promise<AttachResult> {
  const release = holdReload();
  return uploadAttachment(input).finally(release);
}

async function uploadAttachment(input: AttachFileInput): Promise<AttachResult> {
  const file = await maybeCompressImageFile(input.file);
  const { scope } = input;
  if (!isValidFileName(file.name)) {
    throw new AttachmentError('invalid-name', `invalid fileName: ${file.name}`);
  }
  if (file.size < 0 || file.size > MAX_BYTES) {
    throw new AttachmentError('size', `size out of range: ${file.size} (max ${MAX_BYTES})`);
  }
  if (resolveAttachmentMime(file.name, file.type) === null) {
    throw new AttachmentError('mime', `file type not allowed: ${file.name}`);
  }
  const grantRes = await fetchWithSession('/api/uploads/grant', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      kind: 'attachment',
      fileName: file.name,
      mimeType: file.type || 'application/octet-stream',
      size: file.size,
      scope,
    }),
  });
  if (!grantRes.ok) {
    const body = await grantRes.text();
    if (/quota exceeded/i.test(body)) {
      throw new AttachmentError('quota', `grant failed: ${grantRes.status} ${body}`);
    }
    throw new AttachmentError('grant', `grant failed: ${grantRes.status} ${body}`);
  }
  const grantBody = (await grantRes.json()) as GrantResponse;
  const form = new FormData();
  form.set('grant', grantBody.grant);
  form.set('file', file, file.name);
  const upRes = await fetchWithSession(`${grantBody.uploadUrl}/upload`, {
    method: 'POST',
    body: form,
  });
  if (!upRes.ok) {
    const body = await upRes.text();
    if (/quota exceeded/i.test(body)) {
      throw new AttachmentError('quota', `upload failed: ${upRes.status} ${body}`);
    }
    throw new AttachmentError('upload', `upload failed: ${upRes.status} ${body}`);
  }
  return {
    token: `![${file.name}](attachment:${grantBody.key})`,
    fileName: file.name,
    mimeType: file.type || 'application/octet-stream',
    sizeBytes: file.size,
    key: grantBody.key,
    attachmentId: grantBody.attachmentId,
  };
}
