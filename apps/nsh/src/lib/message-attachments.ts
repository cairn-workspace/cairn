import {
  INLINE_IMAGE_MIME_BY_EXT,
  isImageAttachmentExt,
  parseAttachmentTokenLines,
} from "../../../../packages/shared/src/attachment-token";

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

function attachmentOf({ attachmentId, label, ext }: AttachmentRef, index: number): Attachment {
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

export type ReplyPart = { kind: "text"; key: string; text: string } | Attachment;

export function splitReply(text: string): ReplyPart[] {
  const refs = new Map(parseAttachmentTokenLines(text).map((ref) => [ref.line, ref]));
  const parts: ReplyPart[] = [];
  let words: string[] = [];
  const flush = () => {
    const joined = words.join("\n").replace(/^\s*\n|\s+$/g, "");
    if (joined.trim()) parts.push({ kind: "text", key: `text-${parts.length}`, text: joined });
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
  return parts;
}
