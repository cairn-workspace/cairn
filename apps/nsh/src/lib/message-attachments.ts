import { markedParagraph } from "../../../../packages/shared/src/protocol/reply-mark";
import { type ReplyWidget, splitReplyWidgets } from "../../../../packages/shared/src/protocol/reply-widget";
import {
  INLINE_IMAGE_MIME_BY_EXT,
  isImageAttachmentExt,
  parseAttachmentTokenLines,
} from "../../../../packages/shared/src/protocol/attachment-token";
import type { Program } from "acorn";
import { type I18nKey, t } from "../i18n";
import { mentionsIn } from "../../../../packages/shared/src/tools/mentions";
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

export function isMarkdownFile(ext: string): boolean {
  return /^(?:md|markdown|mdx)$/i.test(ext.trim());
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

const FILE_TYPE_KEYS: Record<string, I18nKey> = {
  csv: "attachment.csv",
  tsv: "attachment.tsv",
  xls: "attachment.excel",
  xlsx: "attachment.excel",
  doc: "attachment.word",
  docx: "attachment.word",
  ppt: "attachment.ppt",
  pptx: "attachment.ppt",
  zip: "attachment.archive",
  tar: "attachment.archive",
  gz: "attachment.archive",
  tgz: "attachment.archive",
  rar: "attachment.archive",
  "7z": "attachment.archive",
  mp4: "attachment.video",
  mov: "attachment.video",
  m4v: "attachment.video",
  mp3: "attachment.audio",
  wav: "attachment.audio",
};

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
};

export function fileTypeName(ext: string): string {
  const key = ext.toLowerCase();
  if (FILE_TYPE_KEYS[key]) return t(FILE_TYPE_KEYS[key]!);
  if (FILE_TYPE_NAMES[key]) return FILE_TYPE_NAMES[key]!;
  if (isPageFile(key)) return "HTML";
  return key ? key.toUpperCase() : t("attachment.file");
}

export function textPreviewHtml(text: string): string {
  const escaped = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return `<!doctype html><meta charset="utf-8"><style>:root{color-scheme:light dark}body{margin:0;padding:16px 18px;font:12.5px/1.6 ui-monospace,Menlo,monospace;white-space:pre-wrap;overflow-wrap:anywhere}</style><body>${escaped}</body>`;
}

export type ReplyPart = { kind: "text"; key: string; text: string; marked?: boolean } | { kind: "ui"; key: string; node: UiElement } | { kind: "diagram"; key: string; source: string } | ({ kind: "widget"; key: string } & ReplyWidget) | Attachment;

const DIAGRAM_FENCE = /^```mermaid[^\S\n]*\n([\s\S]*?)\n```[^\S\n]*$/gm;
const MD_IMAGE_LINE = /^!\[([^\]]*)\]\((\/[^)\s]+\.(?:png|jpe?g|webp|gif))\)$/i;
export const LOCAL_IMAGE = "local:";

export const imageFileNameOf = (path: string): string => path.split("/").at(-1) || path;

export const localImageSrc = (path: string): string => `file://${encodeURI(path)}`;

export function localImage(path: string, key: string, label = imageFileNameOf(path)): Extract<Attachment, { kind: "image" }> {
  const ext = path.split(".").at(-1)!.toLowerCase();
  return { kind: "image", key, attachmentId: `${LOCAL_IMAGE}${path}`, label, mime: `image/${ext === "jpg" ? "jpeg" : ext}` };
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

export const THUMBNAIL_LIMIT = 6;

export function onlyPage(parts: readonly ReplyPart[]): string | null {
  const pages = parts.flatMap((part) => (part.kind === "file" && isPageFile(part.ext) ? [part.attachmentId] : []));
  return pages.length === 1 ? pages[0]! : null;
}

export function drawnPagesOf(replies: readonly string[]): ReadonlySet<string> {
  return new Set(replies.flatMap((text) => onlyPage(splitReply(text)) ?? []).slice(-THUMBNAIL_LIMIT));
}

const ATTACHMENT_KEY_ID_RE = /^[A-Za-z0-9_-]+\/([A-Za-z0-9_-]+)\.[a-z0-9]{1,10}$/i;

export function pagesNotIn(pages: readonly { fileName: string; attachmentId: string }[], replies: readonly string[]): MessageFile[] {
  const said = new Set(
    replies.flatMap((text) => {
      const fromParts = splitReply(text).flatMap((part) => (part.kind === "file" ? [part.attachmentId, part.label] : []));
      const fromInline = mentionsIn(text, "attachment").flatMap((mention) => {
        const keyMatch = ATTACHMENT_KEY_ID_RE.exec(mention.id);
        return keyMatch ? [mention.id, keyMatch[1]!, mention.label] : [mention.id, mention.label];
      });
      return [...fromParts, ...fromInline];
    }),
  );
  return pages
    .filter((page) => !said.has(page.attachmentId) && !said.has(page.fileName))
    .map((page) => ({ kind: "file", key: page.attachmentId, attachmentId: page.attachmentId, label: page.fileName, ext: "html" }));
}

export interface ReadReply {
  parts: ReplyPart[];
  scripts: Program[];
  waiting: boolean;
}

export const splitReply = (text: string): ReplyPart[] => readReply(text).parts;

export function readReply(text: string, options?: { streaming?: boolean }): ReadReply {
  const streaming = options?.streaming ?? false;
  const read: ReadReply = { parts: [], scripts: [], waiting: false };
  for (const written of splitReplyWidgets(text)) {
    if ("text" in written) readPieces(written.text, read, streaming);
    else {
      if (written.html.trim() || (!written.closed && streaming)) read.parts.push({ kind: "widget", key: `widget-${read.parts.length}`, ...written });
      read.waiting = !written.closed;
    }
  }
  return read;
}

function readPieces(text: string, read: ReadReply, streaming: boolean) {
  for (const piece of splitUi(text)) {
    const begun = "block" in piece && (piece.block.closed || hasContent(piece.block.node));
    if ("block" in piece) read.waiting = piece.block.node?.type !== "element" || !piece.block.closed;
    else if (piece.text.trim()) read.waiting = false;
    if ("text" in piece) addWords(piece.text, read.parts, streaming);
    else if (piece.block.node?.type === "script") read.scripts.push(piece.block.node.ast);
    else if (piece.block.node && begun) {
      collectScripts(piece.block.node, read.scripts);
      read.parts.push({ kind: "ui", key: `ui-${read.parts.length}-${piece.block.node.name}`, node: piece.block.node });
    }
  }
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

function addWords(text: string, parts: ReplyPart[], streaming: boolean) {
  const refs = new Map(parseAttachmentTokenLines(text).map((ref) => [ref.line, ref]));
  let words: string[] = [];
  const flush = () => {
    for (const piece of splitDiagrams(words.join("\n"))) {
      if ("source" in piece) {
        parts.push({ kind: "diagram", key: `diagram-${parts.length}`, source: piece.source });
        continue;
      }
      const joined = piece.text.replace(/^\s*\n|\s+$/g, "");
      const marked = streaming || parts.some((part) => part.kind === "text" && part.marked) ? null : markedParagraph(joined);
      for (const words of marked ? [marked.before, marked.paragraph, marked.after] : [joined]) {
        if (words.trim()) parts.push({ kind: "text", key: `text-${parts.length}`, text: words.replace(/^\s*\n|\s+$/g, ""), ...(words === marked?.paragraph ? { marked: true } : {}) });
      }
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
    const picture = MD_IMAGE_LINE.exec(line.trim());
    if (picture) {
      flush();
      parts.push(localImage(picture[2]!, `md-img-${parts.length}`, picture[1]?.trim() || undefined));
      continue;
    }
    words.push(line);
  }
  flush();
}
