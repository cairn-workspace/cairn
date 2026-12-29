import { readFile, stat } from "fs/promises";
import { Picker } from "nsh";
import { uploadAttachment } from "../../api/cairn-client";
import type { PendingAttachment } from "../../api/types";
import { getLocale, t } from "../../i18n";
import { joinWords } from "../../lib/task-standing";
import { showToast } from "../../lib/toast";
import { pickAttachmentViaNativeBridge } from "../../mobile/phone-bridge";
import { removeNote, retryNote } from "./artifact-notes";
import {
  errorText,
  hostConfig,
  MAIN_ATTACHMENT_SCOPE,
  pendingAttachmentsFor,
  setPendingAttachmentsFor,
  updatePendingAttachmentsFor,
} from "./state";

const pickedFiles = new Map<string, File>();

const fileKey = (scope: string, id: string) => `${scope}::${id}`;

export function removePendingAttachment(id: string, scope = MAIN_ATTACHMENT_SCOPE) {
  if (scope === MAIN_ATTACHMENT_SCOPE && pendingAttachmentsFor(scope).some((a) => a.id === id && a.note)) {
    return void removeNote(id);
  }
  pickedFiles.delete(fileKey(scope, id));
  updatePendingAttachmentsFor(scope, (prev) => prev.filter((a) => a.id !== id));
}

async function uploadPickedFile(file: File, scope = MAIN_ATTACHMENT_SCOPE) {
  if (!hostConfig()) {
    showToast(t("storeSessions.connectCairnFirst"));
    return;
  }
  const id = `att-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  pickedFiles.set(fileKey(scope, id), file);
  updatePendingAttachmentsFor(scope, (prev) => [
    ...prev,
    { id, fileName: file.name, mimeType: file.type || "application/octet-stream", sizeBytes: file.size, uploading: true },
  ]);
  await uploadPending(id, file, scope);
}

export async function retryPendingAttachment(id: string, scope = MAIN_ATTACHMENT_SCOPE) {
  if (scope === MAIN_ATTACHMENT_SCOPE && pendingAttachmentsFor(scope).some((a) => a.id === id && a.note)) {
    return retryNote(id);
  }
  const file = pickedFiles.get(fileKey(scope, id));
  if (file) await uploadPending(id, file, scope);
}

async function uploadPending(id: string, file: File, scope: string) {
  const host = hostConfig();
  if (!host) return;
  const patch = (change: Partial<PendingAttachment>) =>
    updatePendingAttachmentsFor(scope, (prev) => prev.map((a) => (a.id === id ? { ...a, ...change } : a)));
  patch({ uploading: true, error: undefined });
  try {
    const { token, key, attachmentId } = await uploadAttachment(host, file, "message");
    pickedFiles.delete(fileKey(scope, id));
    patch({ uploading: false, token, key, attachmentId });
  } catch (err) {
    patch({ uploading: false, error: errorText(err) });
  }
}

export function prepareScopedAttachmentsForSend(
  scope: string,
  raw: string,
): { ok: false } | { ok: true; content: string; restore: () => void } {
  const current = pendingAttachmentsFor(scope);
  const readyAtts = current.filter((a) => !a.uploading && !a.error && a.token);
  const attTokens = readyAtts.map((a) => a.token!).join("\n");
  const trimmed = raw.trim();
  const content = trimmed && attTokens ? `${trimmed}\n\n${attTokens}` : trimmed || attTokens;
  if (!content) return { ok: false };
  if (current.some((a) => a.error)) {
    showToast(t("storeSessions.uploadFailedBeforeSend"));
    return { ok: false };
  }
  if (current.some((a) => a.uploading)) {
    showToast(t("storeSessions.waitUpload"));
    return { ok: false };
  }
  const taken = current;
  const restore = () => {
    if (taken.length > 0 && pendingAttachmentsFor(scope).length === 0) {
      setPendingAttachmentsFor(scope, taken);
    }
  };
  if (taken.length > 0) setPendingAttachmentsFor(scope, []);
  return { ok: true, content, restore };
}

const MAX_ATTACHMENT_BYTES = 32 * 1024 * 1024;

const DROP_MIME_BY_EXT: Record<string, string> = {
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  txt: "text/plain",
  md: "text/markdown",
  json: "application/json",
  ts: "text/plain",
  tsx: "text/plain",
  js: "text/plain",
  py: "text/plain",
  csv: "text/csv",
};

export async function uploadDroppedUris(uris: readonly string[], scope = MAIN_ATTACHMENT_SCOPE) {
  const uploads: Promise<void>[] = [];
  for (const raw of uris) {
    if (!raw.startsWith("file://")) continue;
    const decodedPath = decodeURIComponent(new URL(raw).pathname);
    const name = decodedPath.split("/").filter(Boolean).at(-1) ?? "attachment";
    try {
      const about = await stat(decodedPath);
      if (about.isDirectory() || about.size > MAX_ATTACHMENT_BYTES) {
        const msg = about.isDirectory() ? t("storeSessions.dropDir") : t("storeSessions.dropTooLarge");
        showToast(getLocale().startsWith("zh") ? joinWords(name, msg) : `${name} ${msg}`);
        continue;
      }
      const data = await readFile(decodedPath);
      const ext = (name.split(".").pop() || "").toLowerCase();
      const mime = DROP_MIME_BY_EXT[ext] ?? "application/octet-stream";
      uploads.push(uploadPickedFile(new File([new Uint8Array(data)], name, { type: mime }), scope));
    } catch {
      const p = t("storeSessions.dropUnreadablePrefix");
      const s = t("storeSessions.dropUnreadableSuffix");
      showToast(getLocale().startsWith("zh") ? joinWords(p, name, s) : `${p} ${name} ${s}`);
    }
  }
  await Promise.all(uploads);
}

export async function uploadPastedFiles(
  paste: { files: readonly { name: string; mime: string; data: Uint8Array }[] },
  scope = MAIN_ATTACHMENT_SCOPE,
) {
  await Promise.all(
    paste.files.map((file) => uploadPickedFile(new File([file.data], file.name, { type: file.mime }), scope)),
  );
}

export async function pickAndUploadFiles(scope = MAIN_ATTACHMENT_SCOPE) {
  try {
    const { items } = await pickAttachmentViaNativeBridge("files", {
      pickFiles: (opts) => Picker.pickFiles(opts),
      maxFileBytes: MAX_ATTACHMENT_BYTES,
    });
    for (const item of items) {
      if (item.status === "tooLarge" || !item.file) {
        showToast(t("storeSessions.pickedTooLarge", { name: item.name ?? "" }));
      }
    }
    await Promise.all(
      items.flatMap((item) => (item.status !== "tooLarge" && item.file ? [uploadPickedFile(item.file, scope)] : [])),
    );
  } catch (err) {
    showToast(t("storeSessions.pickFileFailed", { message: errorText(err) }));
  }
}

export async function pickAndUploadImages(scope = MAIN_ATTACHMENT_SCOPE) {
  try {
    const { items } = await pickAttachmentViaNativeBridge("images", {
      pickImages: (opts) => Picker.pickImages(opts),
      pickFiles: (opts) => Picker.pickFiles(opts),
      maxFileBytes: MAX_ATTACHMENT_BYTES,
    });
    await Promise.all(
      items.flatMap((item) => (item.status !== "tooLarge" && item.file ? [uploadPickedFile(item.file, scope)] : [])),
    );
  } catch (err) {
    showToast(t("storeSessions.pickImageFailed", { message: errorText(err) }));
  }
}
