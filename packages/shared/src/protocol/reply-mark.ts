export const MARK_OPEN = '<mark>';
export const MARK_CLOSE = '</mark>';

const CODE = /(`{3,}|~{3,})[\s\S]*?(?:\1|$)|`[^`\n]+`/g;
const TAG = /<\/?mark>|<\/?(?:m(?:a(?:rk?)?)?)?$/g;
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

const ESCAPED_TAG = /(?:\\<|&lt;)(\/?)mark(?:\\?>|&gt;)/g;

/** A model sometimes escapes the tag as Markdown or HTML; it means the same mark. */
function readMarks(markdown: string): string {
  return outsideCode(markdown, (words) => words.replace(ESCAPED_TAG, '<$1mark>'));
}

export function withoutMarks(markdown: string): string {
  return outsideCode(readMarks(markdown), (words) => words.replace(TAG, ''));
}

const PARTIAL_TRAILING_MARK_TAG = /<\/?(?:m(?:a(?:rk?)?)?)?$/;

export function streamingWithMarks(markdown: string): string {
  return outsideCode(readMarks(markdown), (words) => {
    const trimmed = words.replace(PARTIAL_TRAILING_MARK_TAG, '');
    const lastOpen = trimmed.lastIndexOf(MARK_OPEN);
    if (lastOpen < 0) return trimmed;
    const lastClose = trimmed.lastIndexOf(MARK_CLOSE);
    if (lastClose > lastOpen) return trimmed;
    const before = trimmed.slice(0, lastOpen);
    const tail = trimmed.slice(lastOpen + MARK_OPEN.length);
    if (tail.trim() === '' || /\n\s*\n/.test(tail)) return `${before}${tail}`;
    return `${trimmed}${MARK_CLOSE}`;
  });
}

export interface MarkedReply {
  before: string;
  paragraph: string;
  after: string;
}

export function markedParagraph(source: string): MarkedReply | null {
  const markdown = readMarks(source);
  const hidden = outsideCode(markdown, (words) => words).replace(CODE, (code) =>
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
  const to = breaks.find((gap) => gap.index >= end)?.index ?? markdown.length;
  if (BLOCK_START.test(hidden.slice(from, to))) return null;
  return {
    before: withoutMarks(markdown.slice(0, from)),
    paragraph:
      `${withoutMarks(markdown.slice(from, open))}${markdown.slice(open, end)}${withoutMarks(markdown.slice(end, to))}`.trim(),
    after: withoutMarks(markdown.slice(to)),
  };
}
