import { markedParagraph, withoutMarks } from "../../../../packages/shared/src/protocol/reply-mark";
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

const ATTACHMENT_KEY_RE = /^([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+)\.([a-z0-9]{1,10})$/i;
const SIMPLE_ATTACHMENT_ID_RE = /^[A-Za-z0-9_-]+$/;
const INLINE_IMG_TOKEN_RE = /!\[([^\]\n]*)\]\((attachment:[^)\s]+|(?:file:\/\/)?\/[^)\s]+\.(?:png|jpe?g|webp|gif|svg|avif))\)/gi;
const LIST_ITEM_PREFIX_RE = /^\s*(?:[-*+]|\d+[.)])\s+/;
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})/;

function decodeLocalPath(raw: string): string {
  const withoutScheme = raw.replace(/^file:\/\//i, "");
  try {
    return decodeURI(withoutScheme);
  } catch {
    return withoutScheme;
  }
}

function attachmentFromRef(label: string, target: string, index: number): Attachment | null {
  if (target.startsWith("attachment:")) {
    const key = target.slice("attachment:".length);
    const km = ATTACHMENT_KEY_RE.exec(key);
    if (!km) return null;
    return attachmentOf({ line: "", label, key, attachmentId: km[2]!, ext: km[3]!.toLowerCase() }, index);
  }
  const path = decodeLocalPath(target);
  if (!path.startsWith("/")) return null;
  return localImage(path, `local-img-${index}`, label.trim() || undefined);
}

function splitCodeAwareSegments(line: string): { code: boolean; text: string }[] {
  const segments: { code: boolean; text: string }[] = [];
  let i = 0;
  let plainStart = 0;
  while (i < line.length) {
    if (line[i] !== "`") {
      i += 1;
      continue;
    }
    let ticks = 0;
    while (i + ticks < line.length && line[i + ticks] === "`") ticks += 1;
    const closer = "`".repeat(ticks);
    const end = line.indexOf(closer, i + ticks);
    if (end === -1) {
      i += ticks;
      continue;
    }
    if (i > plainStart) segments.push({ code: false, text: line.slice(plainStart, i) });
    segments.push({ code: true, text: line.slice(i, end + ticks) });
    i = end + ticks;
    plainStart = i;
  }
  if (plainStart < line.length) segments.push({ code: false, text: line.slice(plainStart) });
  return segments;
}

function extractLineTokens(
  line: string,
  options: { allowLocalImages: boolean; nextIndex: () => number },
): { items: ({ kind: "text"; text: string } | { kind: "attachment"; attachment: Attachment })[]; found: boolean } {
  const items: ({ kind: "text"; text: string } | { kind: "attachment"; attachment: Attachment })[] = [];
  let found = false;
  for (const seg of splitCodeAwareSegments(line)) {
    if (seg.code) {
      items.push({ kind: "text", text: seg.text });
      continue;
    }
    let last = 0;
    INLINE_IMG_TOKEN_RE.lastIndex = 0;
    for (const m of seg.text.matchAll(INLINE_IMG_TOKEN_RE)) {
      const target = m[2] ?? "";
      if (!options.allowLocalImages && !target.startsWith("attachment:")) continue;
      const att = attachmentFromRef(m[1] ?? "", target, options.nextIndex());
      if (!att) continue;
      if (m.index > last) items.push({ kind: "text", text: seg.text.slice(last, m.index) });
      items.push({ kind: "attachment", attachment: att });
      found = true;
      last = m.index + m[0].length;
    }
    if (last < seg.text.length) items.push({ kind: "text", text: seg.text.slice(last) });
  }
  return { items, found };
}

function fenceStateUpdate(line: string, current: { char: string; len: number } | null): { char: string; len: number } | null {
  const m = FENCE_OPEN_RE.exec(line);
  if (!m) return current;
  const marker = m[1]!;
  if (!current) return { char: marker[0]!, len: marker.length };
  if (marker[0] === current.char && marker.length >= current.len && line.slice(m[0].length).trim() === "") {
    return null;
  }
  return current;
}

export function attachmentOf({ attachmentId, label, ext }: AttachmentRef, index: number): Attachment {
  const key = `${attachmentId}-${index}`;
  return isImageAttachmentExt(ext)
    ? { kind: "image", key, attachmentId, label, mime: INLINE_IMAGE_MIME_BY_EXT[ext] ?? `image/${ext}` }
    : { kind: "file", key, attachmentId, label, ext };
}

export function splitMessageAttachments(text: string): { text: string; attachments: Attachment[] } {
  const attachments: Attachment[] = [];
  const keptLines: string[] = [];
  let fence: { char: string; len: number } | null = null;
  for (const line of text.split("\n")) {
    const nextFence = fenceStateUpdate(line, fence);
    if (fence !== null || nextFence !== null) {
      fence = nextFence;
      keptLines.push(line);
      continue;
    }
    const { items, found } = extractLineTokens(line, {
      allowLocalImages: false,
      nextIndex: () => attachments.length,
    });
    if (!found) {
      keptLines.push(line);
      continue;
    }
    const residual = items
      .flatMap((it) => {
        if (it.kind === "attachment") {
          attachments.push(it.attachment);
          return [];
        }
        return [it.text];
      })
      .join("")
      .replace(/\s{2,}/g, " ")
      .trim();
    if (residual.length > 0 && !/^(?:[-*+]|\d+[.)])$/.test(residual)) keptLines.push(residual);
  }
  if (attachments.length === 0) return { text, attachments: [] };
  const rest = keptLines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return { text: rest, attachments };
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
export const LOCAL_IMAGE = "local:";

export const imageFileNameOf = (path: string): string => path.split("/").at(-1) || path;

export const localImageSrc = (path: string): string => `file://${encodeURI(path)}`;

export function localImage(path: string, key: string, label = imageFileNameOf(path)): Extract<Attachment, { kind: "image" }> {
  const ext = (path.split(".").at(-1) || "png").toLowerCase();
  const mime = INLINE_IMAGE_MIME_BY_EXT[ext] ?? (ext === "svg" ? "image/svg+xml" : `image/${ext === "jpg" ? "jpeg" : ext}`);
  return { kind: "image", key, attachmentId: `${LOCAL_IMAGE}${path}`, label, mime };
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
  let words: string[] = [];
  let fence: { char: string; len: number } | null = null;
  const flush = () => {
    for (const piece of splitDiagrams(words.join("\n"))) {
      if ("source" in piece) {
        parts.push({ kind: "diagram", key: `diagram-${parts.length}`, source: piece.source });
        continue;
      }
      const joined = piece.text.replace(/^\s*\n|\s+$/g, "");
      const alreadyMarked = parts.some((part) => part.kind === "text" && part.marked);
      const marked = streaming || alreadyMarked ? null : markedParagraph(joined);
      const plainJoined = !streaming && alreadyMarked ? withoutMarks(joined) : joined;
      for (const segment of marked ? [marked.before, marked.paragraph, marked.after] : [plainJoined]) {
        if (segment.trim()) parts.push({ kind: "text", key: `text-${parts.length}`, text: segment.replace(/^\s*\n|\s+$/g, ""), ...(segment === marked?.paragraph ? { marked: true } : {}) });
      }
    }
    words = [];
  };
  let localCounter = 0;
  for (const line of text.split("\n")) {
    const nextFence = fenceStateUpdate(line, fence);
    if (fence !== null || nextFence !== null) {
      fence = nextFence;
      words.push(line);
      continue;
    }
    const { items, found } = extractLineTokens(line, {
      allowLocalImages: true,
      nextIndex: () => parts.length + localCounter++,
    });
    if (!found) {
      words.push(line);
      continue;
    }
    const nonTokenText = items
      .flatMap((it) => (it.kind === "text" ? [it.text] : []))
      .join("");
    const onlyListPrefixAndTokens =
      nonTokenText.trim().length === 0 ||
      (LIST_ITEM_PREFIX_RE.test(nonTokenText) && nonTokenText.replace(LIST_ITEM_PREFIX_RE, "").trim().length === 0);
    if (onlyListPrefixAndTokens) {
      flush();
      for (const it of items) {
        if (it.kind === "attachment") {
          parts.push({ ...it.attachment, key: `${it.attachment.attachmentId}-${parts.length}` });
        }
      }
      continue;
    }
    let textBuf = "";
    for (const it of items) {
      if (it.kind === "text") {
        textBuf += it.text;
        continue;
      }
      if (textBuf.trim()) {
        words.push(textBuf.trimEnd());
      }
      textBuf = "";
      flush();
      parts.push({ ...it.attachment, key: `${it.attachment.attachmentId}-${parts.length}` });
    }
    if (textBuf.trim()) words.push(textBuf.trimStart());
  }
  flush();
}

export type GroupedReplyPart =
  | { kind: "attachments"; key: string; items: Attachment[] }
  | { kind: "page"; key: string; part: MessageFile }
  | Exclude<ReplyPart, Attachment>;

export function groupReplyParts(parts: readonly ReplyPart[], onlyPageId: string | null): GroupedReplyPart[] {
  const out: GroupedReplyPart[] = [];
  let buf: Attachment[] = [];
  const flushBuf = () => {
    if (buf.length === 0) return;
    out.push({ kind: "attachments", key: `attachments-${buf[0]!.key}`, items: buf });
    buf = [];
  };
  for (const part of parts) {
    if (part.kind === "file" && part.attachmentId === onlyPageId) {
      flushBuf();
      out.push({ kind: "page", key: part.key, part });
      continue;
    }
    if (part.kind === "image" || part.kind === "file") {
      buf.push(part);
      continue;
    }
    flushBuf();
    out.push(part);
  }
  flushBuf();
  return out;
}

export function isAttachmentOnlyParts(parts: readonly ReplyPart[]): boolean {
  return parts.length > 0 && parts.every((part) => part.kind === "image" || part.kind === "file");
}

export interface ReplyAttachmentMentionMeta {
  attachmentId: string;
  key: string;
  label: string;
  ext: string;
  mimeType?: string;
}

const extOfLabel = (name: string): string => {
  const dot = name.lastIndexOf(".");
  return dot >= 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : "";
};

export function collectReplyAttachmentMentions(
  parts: readonly ReplyPart[],
  rawText: string,
): ReplyAttachmentMentionMeta[] {
  const out: ReplyAttachmentMentionMeta[] = [];
  const seen = new Set<string>();
  const push = (entry: ReplyAttachmentMentionMeta) => {
    if (!entry.attachmentId || seen.has(entry.attachmentId)) return;
    seen.add(entry.attachmentId);
    out.push(entry);
  };
  for (const mention of mentionsIn(rawText, "attachment")) {
    const keyMatch = ATTACHMENT_KEY_RE.exec(mention.id);
    if (keyMatch) {
      const ext = keyMatch[3]!.toLowerCase();
      push({
        attachmentId: keyMatch[2]!,
        key: mention.id,
        label: mention.label,
        ext,
        ...(isImageAttachmentExt(ext) ? { mimeType: INLINE_IMAGE_MIME_BY_EXT[ext] ?? `image/${ext}` } : {}),
      });
    } else if (SIMPLE_ATTACHMENT_ID_RE.test(mention.id)) {
      const ext = extOfLabel(mention.label);
      push({
        attachmentId: mention.id,
        key: mention.id,
        label: mention.label,
        ext,
        ...(isImageAttachmentExt(ext) ? { mimeType: INLINE_IMAGE_MIME_BY_EXT[ext] ?? `image/${ext}` } : {}),
      });
    }
  }
  for (const part of parts) {
    if (part.kind === "image") {
      const ext = extOfLabel(part.label) || (part.mime.split("/")[1] ?? "png").replace("jpeg", "jpg").replace("svg+xml", "svg");
      push({ attachmentId: part.attachmentId, key: part.key, label: part.label, ext, mimeType: part.mime });
    } else if (part.kind === "file") {
      push({ attachmentId: part.attachmentId, key: part.key, label: part.label, ext: part.ext });
    }
  }
  return out;
}

export function collectReplyMediaPool(
  parts: readonly ReplyPart[],
  rawText: string,
  uiImages: readonly Attachment[] = [],
): Attachment[] {
  const out: Attachment[] = [];
  const seen = new Set<string>();
  const push = (item: Attachment) => {
    if (!opensInViewer(item) || seen.has(item.attachmentId)) return;
    seen.add(item.attachmentId);
    out.push(item);
  };
  for (const meta of collectReplyAttachmentMentions(parts, rawText)) {
    if (isImageAttachmentExt(meta.ext)) {
      push({
        kind: "image",
        key: meta.key,
        attachmentId: meta.attachmentId,
        label: meta.label,
        mime: meta.mimeType ?? INLINE_IMAGE_MIME_BY_EXT[meta.ext] ?? `image/${meta.ext}`,
      });
    } else if (isVideoFile(meta.ext)) {
      push({
        kind: "file",
        key: meta.key,
        attachmentId: meta.attachmentId,
        label: meta.label,
        ext: meta.ext,
      });
    }
  }
  for (const part of parts) {
    if (part.kind === "image" || part.kind === "file") push(part);
  }
  for (const item of uiImages) push(item);
  return out;
}
