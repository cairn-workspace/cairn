import { renderAttachmentTokensToLabels } from './attachment-token.js';

const HEADING_MARKER = /^[ \t]{0,3}#{1,6}[ \t]+/gm;
const LIST_MARKER = /^[ \t]{0,3}(?:[-*+]|\d+\.)[ \t]+/gm;
const QUOTE_MARKER = /^[ \t]{0,3}>[ \t]?/gm;
const BOLD = /\*\*([^*\n]+)\*\*|__([^_\n]+)__/g;
const CODE_SPAN = /`([^`\n]+)`/g;
const TRAILING_SPACE = /[ \t]+\n/g;
const BLANK_LINES = /\n{2,}/g;
const WHITESPACE_CHAR = /\s/u;
const ATTACHMENT_SCHEMES = ['attachment:'] as const;
const REFERENCE_SCHEMES = [
  'todo:',
  'project:',
  'agent:',
  'skill:',
  'machine:',
  'schedule:',
] as const;

function isWhitespace(char: string): boolean {
  return char !== '' && WHITESPACE_CHAR.test(char);
}

function replaceBracketLinks(
  text: string,
  schemes: readonly string[],
  minimumTargetLength: number,
): string {
  const length = text.length;
  const nextClose = new Int32Array(length + 1);
  const nextNewline = new Int32Array(length + 1);
  const nextTargetStop = new Int32Array(length + 1);
  nextClose[length] = length;
  nextNewline[length] = length;
  nextTargetStop[length] = length;
  let close = length;
  let newline = length;
  let targetStop = length;
  for (let index = length - 1; index >= 0; index--) {
    const char = text.charAt(index);
    if (char === ']') close = index;
    if (char === '\n') newline = index;
    if (char === ')' || isWhitespace(char)) targetStop = index;
    nextClose[index] = close;
    nextNewline[index] = newline;
    nextTargetStop[index] = targetStop;
  }

  const parts: string[] = [];
  let index = 0;
  while (index < length) {
    if (text.charAt(index) !== '[') {
      parts.push(text.charAt(index));
      index++;
      continue;
    }
    const closeIndex = nextClose[index + 1] ?? length;
    const newlineIndex = nextNewline[index + 1] ?? length;
    let matched = false;
    if (
      closeIndex < length &&
      closeIndex < newlineIndex &&
      closeIndex > index + 1 &&
      text.charAt(closeIndex + 1) === '('
    ) {
      for (const scheme of schemes) {
        const targetStart = closeIndex + 2 + scheme.length;
        if (text.slice(closeIndex + 2, targetStart) !== scheme) continue;
        const targetEnd = targetStart <= length ? (nextTargetStop[targetStart] ?? length) : length;
        if (
          targetEnd - targetStart >= minimumTargetLength &&
          targetEnd < length &&
          text.charAt(targetEnd) === ')'
        ) {
          parts.push(text.slice(index + 1, closeIndex));
          index = targetEnd + 1;
          matched = true;
          break;
        }
      }
    }
    if (!matched) {
      parts.push(text.charAt(index));
      index++;
    }
  }
  return parts.join('');
}

export function notificationPlainText(text: string): string {
  const withoutAttachmentLinks = replaceBracketLinks(
    renderAttachmentTokensToLabels(text),
    ATTACHMENT_SCHEMES,
    0,
  )
    .replace(HEADING_MARKER, '')
    .replace(LIST_MARKER, '')
    .replace(QUOTE_MARKER, '')
    .replace(
      BOLD,
      (_, bold: string | undefined, underline: string | undefined) => bold ?? underline ?? '',
    )
    .replace(CODE_SPAN, '$1');
  return replaceBracketLinks(withoutAttachmentLinks, REFERENCE_SCHEMES, 1)
    .replace(TRAILING_SPACE, '\n')
    .replace(BLANK_LINES, '\n')
    .trim();
}
