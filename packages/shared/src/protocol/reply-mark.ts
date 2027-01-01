export const MARK_OPEN = '<mark>';
export const MARK_CLOSE = '</mark>';

const CODE = /(`{3,}|~{3,})[\s\S]*?(?:\1|$)|`[^`\n]+`/g;
const ESCAPED_MARK_OPEN =
  /\\*<\s*mark(?:\s+[^>\n]*?)?\s*\\*>|\\*&lt;\s*mark(?:\s+[^&<\n]*?)?\s*&gt;/gi;
const ESCAPED_MARK_CLOSE = /\\*<\s*\\*\/\s*mark\s*\\*>|\\*&lt;\s*\/\s*mark\s*&gt;/gi;
const PARTIAL_TRAILING_MARK_TAG = /(?:\\+<|&lt;|<)\/?(?:m(?:a(?:rk?)?)?)?$/i;
const TAG = /<\/?mark>|(?:\\+<|&lt;|<)\/?(?:m(?:a(?:rk?)?)?)?$/gi;
const BLOCK_START = /^\s*(?:#{1,6}\s|>|[-*+]\s|\d+[.)]\s|\||<(?!mark>))/;

function outsideCode(markdown: string, change: (words: string) => string): string {
  let from = 0;
  let out = '';
  for (const code of markdown.matchAll(CODE)) {
    out += change(markdown.slice(from, code.index)) + code[0];
    from = code.index + code[0].length;
  }
  return out + change(markdown.slice(from));
}

function maskCode(markdown: string): string {
  return markdown.replace(CODE, (code) => 'x'.repeat(code.length));
}

export function normalizeMarks(markdown: string): string {
  return outsideCode(markdown, (words) =>
    words.replace(ESCAPED_MARK_CLOSE, MARK_CLOSE).replace(ESCAPED_MARK_OPEN, MARK_OPEN),
  );
}

export function sanitizeMarks(markdown: string): string {
  const normalized = normalizeMarks(markdown);
  const hidden = maskCode(normalized);
  const dropRanges: Array<[number, number]> = [];
  let openTag: { start: number; end: number; contentStart: number } | null = null;
  for (const match of hidden.matchAll(/<\/?mark>|\n[^\S\n]*\n/g)) {
    const token = match[0];
    const start = match.index;
    const end = start + token.length;
    if (token === MARK_OPEN) {
      if (openTag === null) openTag = { start, end, contentStart: end };
      else dropRanges.push([start, end]);
    } else if (token === MARK_CLOSE) {
      if (openTag === null) dropRanges.push([start, end]);
      else {
        if (normalized.slice(openTag.contentStart, start).trim() === '') {
          dropRanges.push([openTag.start, openTag.end], [start, end]);
        }
        openTag = null;
      }
    } else if (openTag !== null) {
      dropRanges.push([openTag.start, openTag.end]);
      openTag = null;
    }
  }
  if (openTag !== null) dropRanges.push([openTag.start, openTag.end]);
  if (dropRanges.length === 0) return normalized;
  dropRanges.sort((a, b) => a[0] - b[0]);
  let out = '';
  let cursor = 0;
  for (const [start, end] of dropRanges) {
    if (start > cursor) out += normalized.slice(cursor, start);
    if (end > cursor) cursor = end;
  }
  return out + normalized.slice(cursor);
}

export function withoutMarks(markdown: string): string {
  return outsideCode(normalizeMarks(markdown), (words) => words.replace(TAG, ''));
}

export function streamingWithMarks(markdown: string): string {
  const normalized = normalizeMarks(markdown);
  const trimmed = outsideCode(normalized, (words) => words.replace(PARTIAL_TRAILING_MARK_TAG, ''));
  const hidden = maskCode(trimmed);
  const lastOpen = hidden.lastIndexOf(MARK_OPEN);
  if (lastOpen < 0) return trimmed;
  const lastClose = hidden.lastIndexOf(MARK_CLOSE);
  if (lastClose > lastOpen) return trimmed;
  const before = trimmed.slice(0, lastOpen);
  const tail = trimmed.slice(lastOpen + MARK_OPEN.length);
  if (tail.trim() === '' || /\n\s*\n/.test(hidden.slice(lastOpen + MARK_OPEN.length))) {
    return `${before}${tail}`;
  }
  return `${trimmed}${MARK_CLOSE}`;
}

export interface MarkedReply {
  before: string;
  paragraph: string;
  after: string;
}

export function markedParagraph(markdown: string): MarkedReply | null {
  const normalized = normalizeMarks(markdown);
  const hidden = outsideCode(normalized, (words) => words).replace(CODE, (code) =>
    ' '.repeat(code.length),
  );
  const open = hidden.indexOf(MARK_OPEN);
  if (open < 0) return null;
  const close = hidden.indexOf(MARK_CLOSE, open);
  if (close < 0 || close === open + MARK_OPEN.length) return null;
  const end = close + MARK_CLOSE.length;
  if (/\n\s*\n/.test(hidden.slice(open, end))) return null;
  const breaks = [...hidden.matchAll(/\n[^\S\n]*\n/g)];
  const last = breaks.filter((gap) => gap.index < open).at(-1);
  const from = last === undefined ? 0 : last.index + last[0].length;
  const to = breaks.find((gap) => gap.index >= end)?.index ?? normalized.length;
  if (BLOCK_START.test(hidden.slice(from, to))) return null;
  return {
    before: withoutMarks(normalized.slice(0, from)),
    paragraph:
      `${withoutMarks(normalized.slice(from, open))}${normalized.slice(open, end)}${withoutMarks(normalized.slice(end, to))}`.trim(),
    after: withoutMarks(normalized.slice(to)),
  };
}
