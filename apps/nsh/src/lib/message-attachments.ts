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

const FILE_TYPE_NAMES: Record<string, string> = {
  pdf: "PDF",
  html: "HTML",
  htm: "HTML",
  md: "Markdown",
  mdx: "Markdown",
  ts: "TypeScript",
  tsx: "TypeScript",
  js: "JavaScript",
  jsx: "JavaScript",
  json: "JSON",
  csv: "CSV 表格",
  tsv: "TSV 表格",
  xls: "Excel 表格",
  xlsx: "Excel 表格",
  doc: "Word 文档",
  docx: "Word 文档",
  ppt: "演示文稿",
  pptx: "演示文稿",
  zip: "压缩包",
  tar: "压缩包",
  gz: "压缩包",
  tgz: "压缩包",
  rar: "压缩包",
  "7z": "压缩包",
  mp4: "视频",
  mov: "视频",
  m4v: "视频",
  mp3: "音频",
  wav: "音频",
};

export function fileTypeName(ext: string): string {
  const key = ext.toLowerCase();
  if (FILE_TYPE_NAMES[key]) return FILE_TYPE_NAMES[key]!;
  if (isPageFile(key)) return "HTML";
  return key ? key.toUpperCase() : "文件";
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
const MD_IMAGE_LINE = /^!\[([^\]]*)\]\(([^)\s]+(?:\.(?:png|jpe?g|webp|gif)))(?:\?[^)]*)?\)$/i;

export function imageFileNameOf(src: string): string {
  const parts = src.split(/[\\/]/);
  return parts[parts.length - 1] || src;
}

export function localImageSrc(pathOrUrl: string, hostUrl?: string): string {
  if (/^https?:\/\//i.test(pathOrUrl) || pathOrUrl.startsWith("data:") || pathOrUrl.startsWith("file://")) return pathOrUrl;
  if (hostUrl && pathOrUrl.startsWith("/tmp/cairn-proto-fixture/")) {
    return `${hostUrl.replace(/\/+$/, "")}/fixture-img/${imageFileNameOf(pathOrUrl)}`;
  }
  return `file://${pathOrUrl}`;
}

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
  waiting: boolean;
}

export const splitReply = (text: string): ReplyPart[] => readReply(text).parts;

export function readReply(text: string): ReadReply {
  const read: ReadReply = { parts: [], scripts: [], waiting: false };
  for (const piece of splitUi(text)) {
    const begun = "block" in piece && (piece.block.closed || hasContent(piece.block.node));
    if ("block" in piece) read.waiting = piece.block.node?.type !== "element" || !piece.block.closed;
    else if (piece.text.trim()) read.waiting = false;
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
    if (ref) {
      flush();
      parts.push(attachmentOf(ref, parts.length));
      continue;
    }
    const imgMatch = MD_IMAGE_LINE.exec(line.trim());
    if (imgMatch) {
      flush();
      const alt = imgMatch[1]?.trim() || imageFileNameOf(imgMatch[2] ?? "");
      const rawPath = imgMatch[2] ?? "";
      const ext = (rawPath.split(".").pop() || "png").toLowerCase();
      parts.push({
        kind: "image",
        key: `md-img-${parts.length}`,
        attachmentId: `local:${rawPath}`,
        label: alt,
        mime: ext === "jpg" || ext === "jpeg" ? "image/jpeg" : ext === "webp" ? "image/webp" : ext === "gif" ? "image/gif" : "image/png",
      });
      continue;
    }
    words.push(line);
  }
  flush();
}
