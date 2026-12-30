import type { CairnArtifact, CairnMessage, CairnTodo, OarStreamRecord } from "../api/types";
import { t } from "../i18n";
import { extractMessageText } from "./format";
import { type Attachment, isPageFile, isVideoFile, splitReply } from "./message-attachments";
import { sortTodosByRecencyDesc } from "./recency-order";
import { projectConversationTimeline } from "./work-trace";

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
  const worked = projectConversationTimeline({ mode: "worker", records, active: false }).items.flatMap((row) => [
    ...(row.steps ?? []).filter((s) => s.kind === "note").map((s) => s.detail),
    ...(row.kind === "assistant" ? [row.text] : []),
  ]);
  return [...said, ...worked];
}

export function collectOutputs(pages: readonly CairnArtifact[], replies: readonly string[], apps: readonly CairnTodo[] = []): Output[] {
  const found = new Map<string, Output>(
    sortTodosByRecencyDesc(apps).flatMap((todo): [string, Output][] =>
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

export type MakeCategory = "all" | "pages" | "docs" | "code";

export interface MakeArtifactItem {
  key: string;
  title: string;
  category: Exclude<MakeCategory, "all">;
  badge: string;
  meta: string;
  output: Output;
}

const CODE_EXTS = new Set(["ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "rs", "go", "json", "css", "scss", "sh", "bash", "zsh", "sql", "skill", "yaml", "yml", "toml", "xml", "swift", "kt", "java", "c", "cpp", "h"]);
const DOC_EXTS = new Set(["md", "mdx", "txt", "pdf", "doc", "docx", "rtf", "csv", "xls", "xlsx", "ppt", "pptx"]);

function extOfName(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : "";
}

function classifyMakeCategory(output: Output): Exclude<MakeCategory, "all"> {
  if (output.type === "app") return "pages";
  const ext = output.item && output.item.kind === "file" ? output.item.ext.toLowerCase() : extOfName(output.name);
  if (CODE_EXTS.has(ext)) return "code";
  if (DOC_EXTS.has(ext)) return "docs";
  if (output.type === "page") return "pages";
  return "docs";
}

const EXTERNAL_LINK_ARTIFACT_RE = /^external-link-[a-f0-9]+\.html$/i;

export function isExternalLinkArtifact(name: string): boolean {
  return EXTERNAL_LINK_ARTIFACT_RE.test(name);
}

function formatOutputBadge(output: Output): string {
  if (isExternalLinkArtifact(output.name)) return t("outputs.badge.publicLink");
  if (output.type === "app") return t("phoneMake.badge.app");
  if (output.type === "image") return t("phoneMake.badge.image");
  if (output.type === "video") return t("phoneMake.badge.video");
  const ext = output.item && output.item.kind === "file" ? output.item.ext.toLowerCase() : extOfName(output.name);
  if (ext === "html" || ext === "htm") return t("phoneMake.badge.webPage");
  if (ext === "md" || ext === "mdx") return "MD";
  if (ext === "skill") return "SKILL";
  if (CODE_EXTS.has(ext)) return ext.toUpperCase();
  if (output.type === "page") return t("phoneMake.badge.webPage");
  return ext ? ext.toUpperCase() : t("phoneMake.badge.file");
}

export function buildMakeItems(items: readonly Output[]): MakeArtifactItem[] {
  return items.map((output) => {
    const badge = formatOutputBadge(output);
    const meta = isExternalLinkArtifact(output.name)
      ? t("outputs.meta.publicLink")
      : output.artifact && output.artifact.seq > 0
        ? t("phoneMake.meta.version", { seq: output.artifact.seq })
        : t("phoneMake.meta.recent");
    return {
      key: output.key,
      title: output.name,
      category: classifyMakeCategory(output),
      badge,
      meta,
      output,
    };
  });
}

export function filterMakeItems(items: readonly MakeArtifactItem[], category: MakeCategory, query = ""): MakeArtifactItem[] {
  const needle = query.trim().toLowerCase();
  return items.filter((item) => {
    if (category !== "all" && item.category !== category) return false;
    if (!needle) return true;
    return item.title.toLowerCase().includes(needle) || item.badge.toLowerCase().includes(needle);
  });
}

export interface OpenOutputHandlers {
  openTaskApp: (todoId: string) => void;
  openArtifact: (artifact: NonNullable<Output["artifact"]>) => unknown;
  openReplyFile: (file: Extract<NonNullable<Output["item"]>, { kind: "file" }>) => unknown;
  openAttachment: (item: NonNullable<Output["item"]>) => unknown;
}

export function dispatchOpenOutput(output: Output, handlers: OpenOutputHandlers): "task-app" | "artifact" | "reply-file" | "attachment" | "none" {
  if (output.todoId) {
    handlers.openTaskApp(output.todoId);
    return "task-app";
  }
  if (output.artifact) {
    void handlers.openArtifact(output.artifact);
    return "artifact";
  }
  if (output.item?.kind === "file") {
    void handlers.openReplyFile(output.item);
    return "reply-file";
  }
  if (output.item) {
    void handlers.openAttachment(output.item);
    return "attachment";
  }
  return "none";
}
