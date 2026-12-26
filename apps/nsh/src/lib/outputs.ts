import type { CairnArtifact, CairnMessage, CairnTodo, OarStreamRecord } from "../api/types";
import { t } from "../i18n";
import { extractMessageText } from "./format";
import { type Attachment, isPageFile, isVideoFile, splitReply } from "./message-attachments";
import { groupOarRecords } from "./work-trace";

export type OutputType = "app" | "page" | "image" | "video" | "file";
export type Output = { key: string; type: OutputType; name: string; attachmentId: string } & (
  | { artifact: CairnArtifact; item?: undefined; todoId?: undefined }
  | { item: Attachment; artifact?: undefined; todoId?: undefined }
  | { todoId: string; artifact?: undefined; item?: undefined }
);

export const OUTPUT_TYPE_NAMES: Record<OutputType, string> = {
  get app() {
    return t("outputs.type.app");
  },
  get page() {
    return t("outputs.type.page");
  },
  get image() {
    return t("outputs.type.image");
  },
  get video() {
    return t("outputs.type.video");
  },
  get file() {
    return t("outputs.type.file");
  },
};

function typeOf(item: Attachment): OutputType {
  if (item.kind === "image") return "image";
  if (isPageFile(item.ext)) return "page";
  return isVideoFile(item.ext) ? "video" : "file";
}

export function replyTexts(messages: readonly CairnMessage[], records: OarStreamRecord[]): string[] {
  const said = messages.filter((m) => m.role === "assistant").map((m) => extractMessageText(m.content));
  const worked = groupOarRecords(records).flatMap((row) => [
    ...(row.steps ?? []).filter((s) => s.kind === "note").map((s) => s.detail),
    ...(row.kind === "assistant" ? [row.text] : []),
  ]);
  return [...said, ...worked];
}

export function collectOutputs(pages: readonly CairnArtifact[], replies: readonly string[], apps: readonly CairnTodo[] = []): Output[] {
  const found = new Map<string, Output>(
    apps.flatMap((todo): [string, Output][] =>
      todo.app ? [[`app:${todo.id}`, { key: `app-${todo.id}`, type: "app", name: todo.app.name, attachmentId: "", todoId: todo.id }]] : [],
    ),
  );
  for (const page of pages)
    found.set(page.attachmentId, { key: page.id, type: "page", name: page.fileName, attachmentId: page.attachmentId, artifact: page });
  for (const text of [...replies].reverse())
    for (const item of splitReply(text)) {
      if (item.kind === "text" || item.kind === "ui" || item.kind === "diagram" || item.kind === "widget" || found.has(item.attachmentId)) continue;
      found.set(item.attachmentId, { key: item.attachmentId, type: typeOf(item), name: item.label, attachmentId: item.attachmentId, item });
    }
  return [...found.values()];
}
