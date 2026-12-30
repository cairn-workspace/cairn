import { type BracketLinkShape, replaceBracketLinks } from '../tools/linear-text.js';
export const ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;

export const ATTACHMENT_TOKEN_LINE = /^ {0,3}!\[([^\]\n]*)\]\(attachment:([^)\s]+)\)\s*$/;

export const ATTACHMENT_EXT_SOURCE = '[a-z0-9]{1,10}';
export const ATTACHMENT_KEY_SOURCE = `[A-Za-z0-9_-]+\\/[A-Za-z0-9_-]+\\.${ATTACHMENT_EXT_SOURCE}`;

const ATTACHMENT_KEY = new RegExp(
  `^([A-Za-z0-9_-]+)\\/([A-Za-z0-9_-]+)\\.(${ATTACHMENT_EXT_SOURCE})$`,
);

export interface AttachmentTokenRef {
  line: string;
  label: string;
  key: string;
  attachmentId: string;
  ext: string;
}

export function parseAttachmentTokenLines(text: string): AttachmentTokenRef[] {
  const refs: AttachmentTokenRef[] = [];
  for (const line of text.split('\n')) {
    const m = ATTACHMENT_TOKEN_LINE.exec(line);
    if (m === null) continue;
    const key = m[2] ?? '';
    const km = ATTACHMENT_KEY.exec(key);
    if (km === null) continue;
    refs.push({
      line,
      label: m[1] ?? '',
      key,
      attachmentId: km[2] ?? '',
      ext: km[3] ?? '',
    });
  }
  return refs;
}

export function formatAttachmentToken(fileName: string, key: string): string {
  return `![${fileName}](attachment:${key})`;
}

const INLINE_ATTACHMENT_TOKEN: BracketLinkShape = {
  opener: /!\[/,
  labelEnd: /[\]\n]/,
  head: '](attachment:',
  targetEnd: /[)\s]/,
};

const INLINE_ATTACHMENT_LINK: BracketLinkShape = {
  opener: /\[/,
  labelEnd: /[\]\n]/,
  head: '](attachment:',
  targetEnd: /[)\s]/,
};

const QUESTION_ATTACHMENT_LINE = /^ {0,3}!?\[([^\]\n]*)\]\(attachment:([^)\s]+)\)\s*$/;

export function renderAttachmentTokensToLabels(text: string): string {
  return replaceBracketLinks(
    text,
    INLINE_ATTACHMENT_TOKEN,
    (link) => link.label,
    (_label, target) => target !== '',
  );
}

export function renderAttachmentRefsToLabels(text: string): string {
  const withoutImages = renderAttachmentTokensToLabels(text);
  return replaceBracketLinks(
    withoutImages,
    INLINE_ATTACHMENT_LINK,
    (link) => link.label,
    (_label, target) => target !== '',
  );
}

export function extractInlineAttachmentRefs(text: string): string[] {
  const withoutImages = renderAttachmentTokensToLabels(text);
  const refs: string[] = [];
  const seen = new Set<string>();
  replaceBracketLinks(
    withoutImages,
    INLINE_ATTACHMENT_LINK,
    (link) => {
      if (link.target !== '' && !seen.has(link.target)) {
        seen.add(link.target);
        refs.push(link.target);
      }
      return link.label;
    },
    (_label, target) => target !== '',
  );
  return refs;
}

export function normalizeQuestionAttachmentText(
  text: string,
  resolveAttachment?: (ref: string) => string | null,
): string {
  if (!resolveAttachment) return stripAttachmentTokensForQuestion(text);
  const remainingLines = text.split(/\r?\n/).filter((line) => !ATTACHMENT_TOKEN_LINE.test(line));
  const withoutImages = renderAttachmentTokensToLabels(remainingLines.join('\n'));
  const normalized = replaceBracketLinks(
    withoutImages,
    INLINE_ATTACHMENT_LINK,
    (link) => {
      const resolvedId = resolveAttachment(link.target);
      if (resolvedId && link.label !== '') {
        return `[${link.label}](attachment:${resolvedId})`;
      }
      return link.label;
    },
    (_label, target) => target !== '',
  );
  return normalized.replace(/\n{3,}/g, '\n\n').trim();
}

export function stripAttachmentTokensForQuestion(text: string): string {
  const remainingLines = text.split(/\r?\n/).filter((line) => !QUESTION_ATTACHMENT_LINE.test(line));
  return renderAttachmentRefsToLabels(remainingLines.join('\n'))
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export const INLINE_IMAGE_EXTS = ['png', 'jpg', 'jpeg', 'gif', 'webp'] as const;

export const INLINE_IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
};

export const IMAGE_ATTACHMENT_EXTS = [...INLINE_IMAGE_EXTS, 'svg', 'bmp', 'ico', 'avif'] as const;

export function isImageAttachmentExt(ext: string): boolean {
  return (IMAGE_ATTACHMENT_EXTS as readonly string[]).includes(ext);
}
