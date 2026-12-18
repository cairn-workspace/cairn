import { attachmentExtOf } from '@cairn/shared';
import { AttachmentError, attachFile } from '../api/attachments.js';
import { toast } from '../components/ui/toaster.js';
import { ATTACHMENT_LINE } from '../lib/attachment-line.js';

export interface ClipboardFileItem {
  kind: string;
  getAsFile(): File | null;
}

export interface ClipboardDataLike {
  files?: ArrayLike<File>;
  items?: ArrayLike<ClipboardFileItem>;
}

export function filesFromClipboardData(data: ClipboardDataLike | null | undefined): File[] {
  if (data == null) return [];
  const direct = Array.from(data.files ?? []);
  if (direct.length > 0) return direct;
  const fromItems: File[] = [];
  const items = data.items ?? [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (item != null && item.kind === 'file') {
      const file = item.getAsFile();
      if (file != null) fromItems.push(file);
    }
  }
  return fromItems;
}

export function insertAttachmentTokens(
  value: string,
  tokens: string[],
  caret: number | null,
): { value: string; caret: number } {
  const at = caret == null || caret < 0 || caret > value.length ? value.length : caret;
  if (tokens.length === 0) return { value, caret: at };
  const before = value.slice(0, at);
  const after = value.slice(at);
  const lead = before.length > 0 && !before.endsWith('\n') ? '\n' : '';
  const trail = after.startsWith('\n') ? '' : '\n';
  const block = tokens.join('\n');
  const nextCaret =
    before.length + lead.length + block.length + trail.length + (trail === '' ? 1 : 0);
  return { value: before + lead + block + trail + after, caret: nextCaret };
}

const GENERIC_IMAGE_NAME = /^image\.[a-z0-9]+$/i;

export interface AttachmentToken {
  name: string;
  key: string;
}

export function parseAttachmentTokens(text: string): AttachmentToken[] {
  const out: AttachmentToken[] = [];
  for (const line of text.split('\n')) {
    const hit = ATTACHMENT_LINE.exec(line);
    if (hit !== null) out.push({ name: hit[1] ?? '', key: hit[2] ?? '' });
  }
  return out;
}

export function splitDraft(draft: string): { tokens: string[]; text: string } {
  const tokens: string[] = [];
  const rest: string[] = [];
  for (const line of draft.split('\n')) {
    if (ATTACHMENT_LINE.test(line)) tokens.push(line);
    else rest.push(line);
  }
  if (tokens.length === 0) return { tokens, text: draft };
  while (rest.length > 0 && rest[0]?.trim() === '') rest.shift();
  return { tokens, text: rest.join('\n') };
}

export function joinDraft(tokens: string[], text: string): string {
  if (tokens.length === 0) return text;
  return tokens.join('\n') + (text === '' ? '' : `\n${text}`);
}

export interface PendingAttachment {
  uid: string;
  seq: number;
  name: string;
  mime: string;
  size: number;
  url: string | null;
  failed: boolean;
  errorReason?: string;
}

export function isGenericClipboardName(name: string): boolean {
  const trimmed = name.trim();
  if (trimmed === '') return true;
  if (trimmed.toLowerCase() === 'blob') return true;
  return GENERIC_IMAGE_NAME.test(trimmed);
}

const MIME_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
  'image/bmp': 'bmp',
  'image/x-icon': 'ico',
  'image/vnd.microsoft.icon': 'ico',
  'image/avif': 'avif',
};

export function pastedImageExt(mime: string): string | null {
  const normalized = mime.trim().toLowerCase();
  const mapped = MIME_EXT[normalized];
  if (mapped !== undefined) return mapped;
  if (normalized.startsWith('image/')) {
    const sub = normalized.slice('image/'.length);
    if (/^[a-z0-9]{1,8}$/.test(sub)) return sub;
  }
  return null;
}

function extOfName(name: string): string | null {
  return attachmentExtOf(name) || null;
}

export interface PastedNameCounter {
  begin(draftBlank: boolean): void;
  end(): void;
  next(ext: string): string;
}

export function createPastedNameCounter(): PastedNameCounter {
  let count = 0;
  let inFlight = 0;
  return {
    begin(draftBlank: boolean) {
      if (draftBlank && inFlight === 0) count = 0;
      inFlight += 1;
    },
    end() {
      inFlight = Math.max(0, inFlight - 1);
    },
    next(ext: string) {
      count += 1;
      return `pasted-image-${count}.${ext}`;
    },
  };
}

export function preparePastedFiles(files: readonly File[], counter: PastedNameCounter): File[] {
  return files.map((file) => {
    if (!isGenericClipboardName(file.name)) return file;
    const ext = pastedImageExt(file.type) ?? extOfName(file.name);
    if (ext === null) return file;
    return new File([file], counter.next(ext), {
      type: file.type,
      lastModified: file.lastModified,
    });
  });
}

const failureReasonByFile = new WeakMap<File, string>();

export function takeAttachmentErrorReason(file: File): string | undefined {
  const reason = failureReasonByFile.get(file);
  if (reason !== undefined) failureReasonByFile.delete(file);
  return reason;
}

export function attachmentFailureTitle(err: unknown): string {
  if (err instanceof AttachmentError) {
    if (err.reason === 'size') return '附件超过 10 MB 上限';
    if (err.reason === 'mime') return '不支持该文件类型';
    if (err.reason === 'quota') return '团队附件空间已满';
  }
  return '附件上传失败';
}

export async function uploadMessageAttachments(
  files: File[],
  t: (key: string) => string,
): Promise<string[]> {
  const tokens: string[] = [];
  for (const file of files) {
    try {
      const r = await attachFile({ file, scope: 'message' });
      tokens.push(r.token);
    } catch (err) {
      console.error('attachment failed', file.name, err);
      const title = t(attachmentFailureTitle(err));
      failureReasonByFile.set(file, title);
      toast.error(title, {
        description: file.name,
      });
    }
  }
  return tokens;
}

export const REMOTE_PASTE_CHUNK_BYTES = 700 * 1024;
export const REMOTE_PASTE_CHUNK_TIMEOUT_MS = 30_000;
export const MAX_PASTE_THUMBNAIL_CHIPS = 4;

export interface RemotePasteChunkPayload {
  uploadId: string;
  fileName: string;
  mimeType: string;
  totalBytes: number;
  chunkIndex: number;
  totalChunks: number;
  data: Blob;
}

export interface RemotePasteUploadResult {
  uploadId: string;
  remotePath: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
}

/**
 * Upload a pasted or dropped image to a remote Runner temp path in ~700 KB
 * chunks with a per-chunk 30s timeout.
 */
export async function uploadRemoteClipboardChunked(params: {
  file: File;
  uploadChunk: (
    chunk: RemotePasteChunkPayload,
    signal: AbortSignal,
  ) => Promise<{ remotePath?: string }>;
  chunkSizeBytes?: number;
  timeoutMs?: number;
}): Promise<RemotePasteUploadResult> {
  const chunkSize = Math.max(1, params.chunkSizeBytes ?? REMOTE_PASTE_CHUNK_BYTES);
  const timeoutMs = Math.max(1, params.timeoutMs ?? REMOTE_PASTE_CHUNK_TIMEOUT_MS);
  const totalChunks = Math.max(1, Math.ceil(params.file.size / chunkSize));
  const uploadId = `paste-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const mimeType = params.file.type || 'application/octet-stream';
  let remotePath = '';

  for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex += 1) {
    const start = chunkIndex * chunkSize;
    const end = Math.min(params.file.size, start + chunkSize);
    const data = params.file.slice(start, end, mimeType);
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error('Chunk upload timed out')),
      timeoutMs,
    );
    try {
      const res = await params.uploadChunk(
        {
          uploadId,
          fileName: params.file.name,
          mimeType,
          totalBytes: params.file.size,
          chunkIndex,
          totalChunks,
          data,
        },
        controller.signal,
      );
      if (res.remotePath) remotePath = res.remotePath;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    uploadId,
    remotePath,
    fileName: params.file.name,
    mimeType,
    sizeBytes: params.file.size,
  };
}

/** Keep at most the top 4 most recent image thumbnail chips. */
export function topRecentImageChips<T extends { mime?: string; mimeType?: string }>(
  items: readonly T[],
  limit = MAX_PASTE_THUMBNAIL_CHIPS,
): T[] {
  return items
    .filter((item) => {
      const mime = (item.mime ?? item.mimeType ?? '').toLowerCase();
      return mime.startsWith('image/');
    })
    .slice(-Math.max(0, limit));
}
