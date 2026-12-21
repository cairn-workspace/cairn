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
