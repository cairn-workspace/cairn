import { getLocale, t } from "../../i18n";
import { joinWords } from "../../lib/task-standing";
import { readFile, stat } from "fs/promises";
import { showToast } from "../../lib/toast";
import { Picker } from "nsh";
import { pickAttachmentViaNativeBridge } from "../../mobile/phone-bridge";
import { uploadAttachment } from "../../api/cairn-client";
import type { PendingAttachment } from "../../api/types";
import { hostConfig, pendingAttachments, errorText } from "./state";
import { removeNote, retryNote } from "./artifact-notes";

const pickedFiles = new Map<string, File>();

export function removePendingAttachment(id: string) {
  if (pendingAttachments().some((a) => a.id === id && a.note)) return void removeNote(id);
  pickedFiles.delete(id);
  pendingAttachments.update((prev) => prev.filter((a) => a.id !== id));
}

async function uploadPickedFile(file: File) {
  if (!hostConfig()) {
    showToast(t("storeSessions.connectCairnFirst"));
    return;
  }
  const id = `att-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  pickedFiles.set(id, file);
  pendingAttachments.update((prev) => [
    ...prev,
    { id, fileName: file.name, mimeType: file.type || "application/octet-stream", sizeBytes: file.size, uploading: true },
  ]);
  await uploadPending(id, file);
}

export async function retryPendingAttachment(id: string) {
  if (pendingAttachments().some((a) => a.id === id && a.note)) return retryNote(id);
  const file = pickedFiles.get(id);
  if (file) await uploadPending(id, file);
}

async function uploadPending(id: string, file: File) {
  const host = hostConfig();
  if (!host) return;
  const patch = (change: Partial<PendingAttachment>) => pendingAttachments.update((prev) => prev.map((a) => (a.id === id ? { ...a, ...change } : a)));
  patch({ uploading: true, error: undefined });
  try {
    const { token, key, attachmentId } = await uploadAttachment(host, file, "message");
    pickedFiles.delete(id);
    patch({ uploading: false, token, key, attachmentId });
  } catch (err) {
    patch({ uploading: false, error: errorText(err) });
  }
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

export async function uploadDroppedUris(uris: readonly string[]) {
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
      uploads.push(uploadPickedFile(new File([new Uint8Array(data)], name, { type: mime })));
    } catch {
      const p = t("storeSessions.dropUnreadablePrefix");
      const s = t("storeSessions.dropUnreadableSuffix");
      showToast(getLocale().startsWith("zh") ? joinWords(p, name, s) : `${p} ${name} ${s}`);
    }
  }
  await Promise.all(uploads);
}

export async function uploadPastedFiles(paste: { files: readonly { name: string; mime: string; data: Uint8Array }[] }) {
  await Promise.all(paste.files.map((file) => uploadPickedFile(new File([file.data], file.name, { type: file.mime }))));
}

export async function pickAndUploadFiles() {
  try {
    const { items } = await pickAttachmentViaNativeBridge("files", {
      pickFiles: (opts) => Picker.pickFiles(opts),
      maxFileBytes: MAX_ATTACHMENT_BYTES,
    });
    for (const item of items) if (item.status === "tooLarge" || !item.file) showToast(t("storeSessions.pickedTooLarge", { name: item.name ?? "" }));
    await Promise.all(items.flatMap((item) => (item.status !== "tooLarge" && item.file ? [uploadPickedFile(item.file)] : [])));
  } catch (err) {
    showToast(t("storeSessions.pickFileFailed", { message: errorText(err) }));
  }
}

export async function pickAndUploadImages() {
  try {
    const { items } = await pickAttachmentViaNativeBridge("images", {
      pickImages: (opts) => Picker.pickImages(opts),
      pickFiles: (opts) => Picker.pickFiles(opts),
      maxFileBytes: MAX_ATTACHMENT_BYTES,
    });
    await Promise.all(items.flatMap((item) => (item.status !== "tooLarge" && item.file ? [uploadPickedFile(item.file)] : [])));
  } catch (err) {
    showToast(t("storeSessions.pickImageFailed", { message: errorText(err) }));
  }
}

