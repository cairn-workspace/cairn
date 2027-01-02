export const MARK_OPEN = '<mark>';
export const MARK_CLOSE = '</mark>';

const CODE = /(`{3,}|~{3,})[\s\S]*?(?:\1|$)|`[^`\n]+`/g;
const MARK_TAG = /<\/?mark>/gi;
const PARTIAL_MARK_TAIL_RE = /^(?:<|&lt;)\/?(?:m(?:a(?:rk?)?)?)?$/i;
const MAX_MARK_TAG_SPAN = 256;
const MAX_PARTIAL_MARK_TAIL = 12;
const BLOCK_START = /^\s*(?:#{1,6}\s|>|[-*+]\s|\d+[.)]\s|\||<(?!mark>))/;

function stripTrailingBackslashes(text: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === '\\') end -= 1;
  return end === text.length ? text : text.slice(0, end);
}

function classifyMarkInner(rawInner: string, allowAngleOrAmp: boolean): string | null {
  const trimmed = rawInner.trim();
  if (trimmed === '') return null;
  const isClose = trimmed.startsWith('/');
  if (isClose) {
    const name = trimmed.slice(1).trim().toLowerCase();
    return name === 'mark' ? MARK_CLOSE : null;
  }
  const lower = trimmed.toLowerCase();
  if (lower === 'mark') return MARK_OPEN;
  if (lower.startsWith('mark')) {
    const sep = trimmed[4];
    if (sep !== ' ' && sep !== '\t') return null;
    if (!allowAngleOrAmp && (trimmed.includes('&') || trimmed.includes('<'))) return null;
    return MARK_OPEN;
  }
  return null;
}

function findEntityEnd(words: string, from: number, maxEnd: number): number {
  const limit = Math.min(words.length, maxEnd);
  for (let idx = from; idx < limit; idx += 1) {
    const ch = words[idx];
    if (ch === '\n') return -1;
    if (
      ch === '&' &&
      idx + 4 <= limit &&
      (words[idx + 1] === 'g' || words[idx + 1] === 'G') &&
      (words[idx + 2] === 't' || words[idx + 2] === 'T') &&
      words[idx + 3] === ';'
    ) {
      return idx;
    }
  }
  return -1;
}

function normalizeMarksSegment(words: string): string {
  let out = '';
  let i = 0;
  while (i < words.length) {
    const ch = words[i];
    if (ch === '<') {
      const closeIdx = words.indexOf('>', i + 1);
      if (closeIdx > i && closeIdx - i <= MAX_MARK_TAG_SPAN) {
        const rawSlice = words.slice(i + 1, closeIdx);
        if (!rawSlice.includes('\n')) {
          let inner = rawSlice;
          if (inner.endsWith('\\')) inner = inner.slice(0, -1);
          inner = inner.trim();
          if (inner.startsWith('\\')) inner = inner.slice(1).trim();
          const normalizedTag = classifyMarkInner(inner, true);
          if (normalizedTag !== null) {
            out = stripTrailingBackslashes(out) + normalizedTag;
            i = closeIdx + 1;
            continue;
          }
        }
      }
    } else if (
      ch === '&' &&
      i + 4 <= words.length &&
      (words[i + 1] === 'l' || words[i + 1] === 'L') &&
      (words[i + 2] === 't' || words[i + 2] === 'T') &&
      words[i + 3] === ';'
    ) {
      const closeIdx = findEntityEnd(words, i + 4, i + MAX_MARK_TAG_SPAN + 4);
      if (closeIdx >= i + 4) {
        const inner = words.slice(i + 4, closeIdx);
        const normalizedTag = classifyMarkInner(inner, false);
        if (normalizedTag !== null) {
          out = stripTrailingBackslashes(out) + normalizedTag;
          i = closeIdx + 4;
          continue;
        }
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

function stripTrailingPartialMarkTag(words: string): string {
  const floor = Math.max(0, words.length - MAX_PARTIAL_MARK_TAIL);
  let matchPos = -1;
  for (let i = words.length - 1; i >= floor; i -= 1) {
    const ch = words[i];
    if (ch === '<') {
      matchPos = i;
      break;
    }
    if (
      ch === '&' &&
      i + 4 <= words.length &&
      (words[i + 1] === 'l' || words[i + 1] === 'L') &&
      (words[i + 2] === 't' || words[i + 2] === 'T') &&
      words[i + 3] === ';'
    ) {
      matchPos = i;
      break;
    }
  }
  if (matchPos < 0) return words;
  if (!PARTIAL_MARK_TAIL_RE.test(words.slice(matchPos))) return words;
  let start = matchPos;
  while (start > 0 && words[start - 1] === '\\') start -= 1;
  return words.slice(0, start);
}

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
  return outsideCode(markdown, normalizeMarksSegment);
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
  return outsideCode(normalizeMarks(markdown), (words) =>
    stripTrailingPartialMarkTag(words.replace(MARK_TAG, '')),
  );
}

export function streamingWithMarks(markdown: string): string {
  const normalized = normalizeMarks(markdown);
  const trimmed = outsideCode(normalized, stripTrailingPartialMarkTag);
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
