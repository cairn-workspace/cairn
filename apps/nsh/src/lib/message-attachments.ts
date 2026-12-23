import {
  INLINE_IMAGE_MIME_BY_EXT,
  isImageAttachmentExt,
  parseAttachmentTokenLines,
} from "../../../../packages/shared/src/attachment-token";
import type { Program } from "acorn";
import { splitUi, type UiElement } from "./reply-ui/parse";

export interface MessageImage {
  attachmentId: string;
  label: string;
  mime: string;
}

export interface MessageFile {
  kind: "file";
  key: string;
  attachmentId: string;
  label: string;
  ext: string;
}

export type Attachment = ({ kind: "image"; key: string } & MessageImage) | MessageFile;

type AttachmentRef = ReturnType<typeof parseAttachmentTokenLines>[number];

export function attachmentOf({ attachmentId, label, ext }: AttachmentRef, index: number): Attachment {
  const key = `${attachmentId}-${index}`;
  return isImageAttachmentExt(ext)
    ? { kind: "image", key, attachmentId, label, mime: INLINE_IMAGE_MIME_BY_EXT[ext] ?? `image/${ext}` }
    : { kind: "file", key, attachmentId, label, ext };
}

export function splitMessageAttachments(text: string): { text: string; attachments: Attachment[] } {
  const refs = parseAttachmentTokenLines(text);
  if (refs.length === 0) return { text, attachments: [] };
  const tokenLines = new Set(refs.map((ref) => ref.line));
  const rest = text
    .split("\n")
    .filter((line) => !tokenLines.has(line))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { text: rest, attachments: refs.map(attachmentOf) };
}

export function splitQuote(text: string): { quote: string | null; body: string } {
  const lines = text.split("\n");
  const end = lines.findIndex((line) => !line.startsWith(">"));
  const quoted = end < 0 ? lines : lines.slice(0, end);
  if (quoted.length === 0) return { quote: null, body: text };
  return {
    quote: quoted.map((line) => line.replace(/^> ?/, "")).join("\n").trim() || null,
    body: end < 0 ? "" : lines.slice(end).join("\n").trim(),
  };
}

const TEXT_EXTS = new Set(["md", "txt", "log", "json", "jsonl", "csv", "tsv", "yml", "yaml", "toml", "xml", "ts", "tsx", "js", "jsx", "css", "py", "rs", "go", "sh", "sql", "diff", "patch"]);

export function isPageFile(ext: string): boolean {
  return /^html?$/.test(ext);
}

export function isTextFile(ext: string): boolean {
  return TEXT_EXTS.has(ext);
}

const VIDEO_EXTS = new Set(["mp4", "mov", "m4v"]);

export function isVideoFile(ext: string): boolean {
  return VIDEO_EXTS.has(ext);
}

export function opensInViewer(item: Attachment): boolean {
  return item.kind === "image" || isVideoFile(item.ext);
}

export function fileTypeName(ext: string): string {
  if (isPageFile(ext)) return "HTML";
  if (ext === "md") return "Markdown";
  return ext.toUpperCase();
}

export function fileKindLabel(ext: string): string {
  if (isVideoFile(ext)) return `视频 · ${fileTypeName(ext)}`;
  return `${fileTypeName(ext)} · ${isPageFile(ext) || isTextFile(ext) ? "在右侧打开" : "快速查看"}`;
}

export function textPreviewHtml(text: string): string {
  const escaped = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return `<!doctype html><meta charset="utf-8"><style>:root{color-scheme:light dark}body{margin:0;padding:16px 18px;font:12.5px/1.6 ui-monospace,Menlo,monospace;white-space:pre-wrap;overflow-wrap:anywhere}</style><body>${escaped}</body>`;
}

export type ReplyPart = { kind: "text"; key: string; text: string } | { kind: "ui"; key: string; node: UiElement } | { kind: "diagram"; key: string; source: string } | Attachment;

const DIAGRAM_FENCE = /^```mermaid[^\S\n]*\n([\s\S]*?)\n```[^\S\n]*$/gm;

function splitDiagrams(text: string): ({ source: string } | { text: string })[] {
  const pieces: ({ source: string } | { text: string })[] = [];
  let from = 0;
  for (const match of text.matchAll(DIAGRAM_FENCE)) {
    pieces.push({ text: text.slice(from, match.index) }, { source: match[1] ?? "" });
    from = match.index + match[0].length;
  }
  pieces.push({ text: text.slice(from) });
  return pieces;
}

export function newestLivePage(replies: readonly string[]): string | null {
  for (const text of [...replies].reverse()) {
    const pages = splitReply(text).flatMap((part) => (part.kind === "file" && isPageFile(part.ext) ? [part.attachmentId] : []));
    if (pages.length > 0) return pages.length === 1 ? pages[0]! : null;
  }
  return null;
}

export interface ReadReply {
  parts: ReplyPart[];
  scripts: Program[];
  waiting: "start" | "more" | null;
}

export const splitReply = (text: string): ReplyPart[] => readReply(text).parts;

export function readReply(text: string): ReadReply {
  const read: ReadReply = { parts: [], scripts: [], waiting: null };
  for (const piece of splitUi(text)) {
    const begun = "block" in piece && (piece.block.closed || hasContent(piece.block.node));
    if ("block" in piece) read.waiting = piece.block.node?.type !== "element" || !begun ? "start" : piece.block.closed ? null : "more";
    else if (piece.text.trim()) read.waiting = null;
    if ("text" in piece) addWords(piece.text, read.parts);
    else if (piece.block.node?.type === "script") read.scripts.push(piece.block.node.ast);
    else if (piece.block.node && begun) {
      collectScripts(piece.block.node, read.scripts);
      read.parts.push({ kind: "ui", key: `ui-${read.parts.length}-${piece.block.node.name}`, node: piece.block.node });
    }
  }
  return read;
}

function hasContent(node: UiElement | { type: "script" } | null): boolean {
  return node?.type === "element" && node.children.some((child) => child.type === "element" || child.type === "expr" || (child.type === "text" && child.value.trim() !== ""));
}

function collectScripts(node: UiElement, scripts: Program[]) {
  for (const child of node.children) {
    if (child.type === "script") scripts.push(child.ast);
    else if (child.type === "element") collectScripts(child, scripts);
  }
}

function addWords(text: string, parts: ReplyPart[]) {
  const refs = new Map(parseAttachmentTokenLines(text).map((ref) => [ref.line, ref]));
  let words: string[] = [];
  const flush = () => {
    for (const piece of splitDiagrams(words.join("\n"))) {
      if ("source" in piece) {
        parts.push({ kind: "diagram", key: `diagram-${parts.length}`, source: piece.source });
        continue;
      }
      const joined = piece.text.replace(/^\s*\n|\s+$/g, "");
      if (joined.trim()) parts.push({ kind: "text", key: `text-${parts.length}`, text: joined });
    }
    words = [];
  };
  for (const line of text.split("\n")) {
    const ref = refs.get(line);
    if (!ref) {
      words.push(line);
      continue;
    }
    flush();
    parts.push(attachmentOf(ref, parts.length));
  }
  flush();
}
