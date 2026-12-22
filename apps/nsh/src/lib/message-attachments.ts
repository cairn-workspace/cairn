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

export function splitMessageAttachments(text: string): { text: string; images: MessageImage[] } {
  const refs = parseAttachmentTokenLines(text).filter((ref) => isImageAttachmentExt(ref.ext));
  if (refs.length === 0) return { text, images: [] };
  const tokenLines = new Set(refs.map((ref) => ref.line));
  const rest = text
    .split("\n")
    .filter((line) => !tokenLines.has(line))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return {
    text: rest,
    images: refs.map((ref) => ({
      attachmentId: ref.attachmentId,
      label: ref.label,
      mime: INLINE_IMAGE_MIME_BY_EXT[ref.ext] ?? `image/${ref.ext}`,
    })),
  };
}

export type ReplyPart =
  | { kind: "text"; key: string; text: string }
  | ({ kind: "image"; key: string } & MessageImage)
  | { kind: "file"; key: string; attachmentId: string; label: string; ext: string };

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
    const { attachmentId, label, ext } = ref;
    const key = `${attachmentId}-${parts.length}`;
    parts.push(
      isImageAttachmentExt(ext)
        ? { kind: "image", key, attachmentId, label, mime: INLINE_IMAGE_MIME_BY_EXT[ext] ?? `image/${ext}` }
        : { kind: "file", key, attachmentId, label, ext },
    );
  }
  flush();
  return parts;
}
