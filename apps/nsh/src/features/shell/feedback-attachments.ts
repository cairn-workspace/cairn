import { readFile, stat } from "fs/promises";
import { Clipboard, Picker } from "nsh";
import {
  attachmentExtOf,
  attachmentKindOf,
  mimeByExtension,
  resolveAttachmentMime,
} from "../../../../../packages/shared/src/protocol/attachment-types";
import {
  FEEDBACK_MAX_ATTACHMENT_BYTES,
  FEEDBACK_MAX_ATTACHMENTS,
  FEEDBACK_MAX_TOTAL_ATTACHMENT_BYTES,
  type FeedbackAttachment,
  type FeedbackAttachmentKind,
} from "../../../../../packages/shared/src/tools/remote-access";
import type { I18nKey } from "../../i18n";
import { pickAttachmentViaNativeBridge } from "../../lib/phone-bridge";

const VIDEO_EXTS = new Set(["mp4", "webm", "mov", "m4v", "ogv"]);
const MAX_INLINE_PREVIEW_BYTES = 2 * 1024 * 1024;

export interface FeedbackAttachmentDraft {
  localId: string;
  attachmentId?: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  kind: FeedbackAttachmentKind;
  uploading: boolean;
  previewUri?: string;
  error?: string;
  file?: File;
}

export interface ClipboardImageReader {
  readText?: () => Promise<string | null | undefined>;
  readImage?: () => Promise<
    | string
    | { mime?: string; data?: Uint8Array; url?: string; uri?: string }
    | null
    | undefined
  >;
}

export function classifyFeedbackAttachmentKind(
  fileName: string,
  mimeType: string,
): FeedbackAttachmentKind {
  const normalizedMime = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (normalizedMime.startsWith("image/") || attachmentKindOf(fileName) === "image") {
    return "image";
  }
  const ext = attachmentExtOf(fileName);
  if (normalizedMime.startsWith("video/") || VIDEO_EXTS.has(ext)) {
    return "video";
  }
  return "file";
}

export function validateFeedbackFile(
  file: { name: string; type: string; size: number },
  current: readonly FeedbackAttachmentDraft[],
):
  | { ok: true; mimeType: string; kind: FeedbackAttachmentKind }
  | { ok: false; errorKey: I18nKey } {
  if (current.length >= FEEDBACK_MAX_ATTACHMENTS) {
    return { ok: false, errorKey: "feedback.errAttachmentCount" };
  }
  const resolvedMime = resolveAttachmentMime(file.name, file.type || "application/octet-stream");
  if (!resolvedMime) {
    return { ok: false, errorKey: "feedback.errAttachmentType" };
  }
  if (!Number.isFinite(file.size) || file.size <= 0 || file.size > FEEDBACK_MAX_ATTACHMENT_BYTES) {
    return { ok: false, errorKey: "feedback.errAttachmentSize" };
  }
  let currentTotal = 0;
  for (const item of current) currentTotal += item.sizeBytes;
  if (currentTotal + file.size > FEEDBACK_MAX_TOTAL_ATTACHMENT_BYTES) {
    return { ok: false, errorKey: "feedback.errAttachmentSize" };
  }
  return {
    ok: true,
    mimeType: resolvedMime,
    kind: classifyFeedbackAttachmentKind(file.name, resolvedMime),
  };
}

export function formatFeedbackAttachmentSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function toFeedbackAttachmentPayload(
  items: readonly FeedbackAttachmentDraft[],
): FeedbackAttachment[] {
  return items
    .filter((item) => !item.uploading && !item.error && Boolean(item.attachmentId))
    .map((item) => ({
      ...(item.attachmentId ? { attachmentId: item.attachmentId } : {}),
      fileName: item.fileName,
      mimeType: item.mimeType,
      sizeBytes: item.sizeBytes,
      kind: item.kind,
    }));
}

export async function createImagePreviewUri(
  file: File,
  mimeType: string,
): Promise<string | undefined> {
  if (!mimeType.startsWith("image/") || file.size <= 0 || file.size > MAX_INLINE_PREVIEW_BYTES) {
    return undefined;
  }
  try {
    const buf = Buffer.from(await file.arrayBuffer());
    return `data:${mimeType};base64,${buf.toString("base64")}`;
  } catch {
    return undefined;
  }
}

export async function readDroppedFeedbackFiles(
  uris: readonly string[],
): Promise<{ files: File[]; errorKey: I18nKey | null }> {
  const files: File[] = [];
  let errorKey: I18nKey | null = null;
  for (const raw of uris) {
    if (!raw.startsWith("file://")) continue;
    try {
      const decodedPath = decodeURIComponent(new URL(raw).pathname);
      const name = decodedPath.split("/").filter(Boolean).at(-1) ?? "attachment";
      const about = await stat(decodedPath);
      if (about.isDirectory()) {
        errorKey = "feedback.errAttachmentType";
        continue;
      }
      if (about.size > FEEDBACK_MAX_ATTACHMENT_BYTES) {
        errorKey = "feedback.errAttachmentSize";
        continue;
      }
      const data = await readFile(decodedPath);
      const mime = mimeByExtension(name) ?? "application/octet-stream";
      files.push(new File([new Uint8Array(data)], name, { type: mime }));
    } catch {
      errorKey = "feedback.errAttachmentUnreadable";
    }
  }
  return { files, errorKey };
}

function decodeImageDataUri(uri: string): { mime: string; data: Uint8Array } | null {
  const match = uri.match(/^data:([^;,]+);base64,(.+)$/);
  if (!match) return null;
  const mime = match[1]!;
  const bytes = Buffer.from(match[2]!, "base64");
  return { mime, data: new Uint8Array(bytes) };
}

export async function readClipboardFeedbackImage(
  reader: ClipboardImageReader = Clipboard,
): Promise<File | null> {
  if (typeof reader.readText === "function") {
    try {
      const text = await reader.readText();
      if (text && text.length > 0) return null;
    } catch {}
  }
  if (typeof reader.readImage !== "function") return null;
  try {
    const img = await reader.readImage();
    if (!img) return null;
    let parsed: { mime: string; data: Uint8Array } | null = null;
    if (typeof img === "string") {
      parsed = decodeImageDataUri(img);
    } else if (img.data) {
      parsed = { mime: img.mime ?? "image/png", data: img.data };
    } else {
      const ref = img.url ?? img.uri;
      if (ref) parsed = decodeImageDataUri(ref);
    }
    if (!parsed || parsed.data.byteLength === 0) return null;
    const ext = parsed.mime.split("/")[1]?.replace(/[^a-z0-9]/gi, "") || "png";
    const name = `screenshot-${Date.now().toString(36)}.${ext}`;
    return new File([parsed.data], name, { type: parsed.mime });
  } catch {
    return null;
  }
}

export async function pickFeedbackFiles(): Promise<{ files: File[]; tooLarge: boolean }> {
  const { items } = await pickAttachmentViaNativeBridge("files", {
    pickFiles: (opts) => Picker.pickFiles(opts),
    maxFileBytes: FEEDBACK_MAX_ATTACHMENT_BYTES,
  });
  let tooLarge = false;
  const files: File[] = [];
  for (const item of items) {
    if (item.status === "tooLarge") {
      tooLarge = true;
    } else if (item.file) {
      files.push(item.file);
    }
  }
  return { files, tooLarge };
}
