import { Picker } from "nsh";
import { readFile, stat } from "fs/promises";
import { INLINE_IMAGE_MIME_BY_EXT, parseAttachmentTokenLines } from "../../../../../packages/shared/src/attachment-token";
import { uploadAttachment } from "../../api/cairn-client";
import type { PendingAttachment } from "../../api/types";
import { joinWords } from "../../lib/task-standing";
import { showToast } from "../../lib/toast";
import { errorText, hostConfig, pendingAttachments } from "./state";

export const MAIN_COMPOSER = "composer";

export function attachmentsOf(scope: string): PendingAttachment[] {
  return pendingAttachments().filter((a) => a.scope === scope);
}

export function hasReadyAttachment(scope: string): boolean {
  return attachmentsOf(scope).some((a) => !a.uploading && !a.error && Boolean(a.token));
}

export function clearAttachments(scope: string) {
  pendingAttachments.update((prev) => prev.filter((a) => a.scope !== scope));
}

export function messageWithAttachments(scope: string, raw: string): string | null {
  const attached = attachmentsOf(scope);
  if (attached.some((a) => a.error)) {
    showToast("有文件没传上去，重试或移除后再发送");
    return null;
  }
  if (attached.some((a) => a.uploading)) {
    showToast("请等待附件上传完成");
    return null;
  }
  const tokens = attached.flatMap((a) => (a.token ? [a.token] : [])).join("\n");
  return [raw.trim(), tokens].filter(Boolean).join("\n\n") || null;
}

export function attachAgain(scope: string, content: string) {
  const again = parseAttachmentTokenLines(content).map((ref): PendingAttachment => ({
    id: `again-${ref.attachmentId}`,
    scope,
    fileName: ref.label,
    mimeType: INLINE_IMAGE_MIME_BY_EXT[ref.ext] ?? "application/octet-stream",
    sizeBytes: 0,
    uploading: false,
    token: ref.line,
    attachmentId: ref.attachmentId,
  }));
  pendingAttachments.update((prev) => [...prev, ...again]);
}

const pickedFiles = new Map<string, File>();

export function removePendingAttachment(id: string) {
  pickedFiles.delete(id);
  pendingAttachments.update((prev) => prev.filter((a) => a.id !== id));
}

async function uploadPickedFile(scope: string, file: File) {
  if (!hostConfig()) {
    showToast("请先连接 Cairn 服务器");
    return;
  }
  const id = `att-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  pickedFiles.set(id, file);
  pendingAttachments.update((prev) => [
    ...prev,
    { id, scope, fileName: file.name, mimeType: file.type || "application/octet-stream", sizeBytes: file.size, uploading: true },
  ]);
  await uploadPending(id, file);
}

export async function retryPendingAttachment(id: string) {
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

export async function uploadDroppedUris(scope: string, uris: readonly string[]) {
  const uploads: Promise<void>[] = [];
  for (const raw of uris) {
    if (!raw.startsWith("file://")) continue;
    const decodedPath = decodeURIComponent(new URL(raw).pathname);
    const name = decodedPath.split("/").filter(Boolean).at(-1) ?? "attachment";
    try {
      const about = await stat(decodedPath);
      if (about.isDirectory() || about.size > MAX_ATTACHMENT_BYTES) {
        showToast(joinWords(name, about.isDirectory() ? "是文件夹，请拖入里面的文件" : "超过 32MB 上限"));
        continue;
      }
      const data = await readFile(decodedPath);
      const ext = (name.split(".").pop() || "").toLowerCase();
      const mime = DROP_MIME_BY_EXT[ext] ?? "application/octet-stream";
      uploads.push(uploadPickedFile(scope, new File([new Uint8Array(data)], name, { type: mime })));
    } catch {
      showToast(joinWords("Cairn 读不到", name, "所在的位置，请先移到个人文件夹"));
    }
  }
  await Promise.all(uploads);
}

export async function uploadPastedFiles(scope: string, paste: { files: readonly { name: string; mime: string; data: Uint8Array }[] }) {
  await Promise.all(paste.files.map((file) => uploadPickedFile(scope, new File([file.data], file.name, { type: file.mime }))));
}

export async function pickAndUploadFiles(scope: string) {
  try {
    const picked = await Picker.pickFiles({ multiple: true, maxSize: MAX_ATTACHMENT_BYTES });
    for (const item of picked) if (item.status === "tooLarge" || !item.file) showToast(`${item.name} 超过 32MB 上限`);
    await Promise.all(picked.flatMap((item) => (item.status !== "tooLarge" && item.file ? [uploadPickedFile(scope, item.file)] : [])));
  } catch (err) {
    showToast(`选择文件失败：${errorText(err)}`);
  }
}

export async function pickAndUploadImages(scope: string) {
  try {
    const picked = await Picker.pickImages({ multiple: true, maxDimension: 2560 });
    await Promise.all(picked.map((item) => uploadPickedFile(scope, item.file)));
  } catch (err) {
    showToast(`选择图片失败：${errorText(err)}`);
  }
}
