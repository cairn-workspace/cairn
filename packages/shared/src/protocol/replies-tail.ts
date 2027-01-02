import { QUICK_REPLIES_MAX, sanitizeQuickReplies } from './quick-replies.js';

export const REPLIES_TAIL_OPEN = '<replies>';
export const REPLIES_TAIL_CLOSE = '</replies>';

export interface RepliesTailReader {
  push(delta: string): string;
  flush(): string;
  take(): string[];
  takeDroppedCount(): number;
  reset(): void;
}

const WHOLE_STRING = /"(?:[^"\\]|\\.)*"/g;
/** The tag as the prompt writes it, and the spelling a model makes of it and the tool parameter `suggestedReplies`. */
const TAG_NAME = '(?:replies|suggested[\\s_-]*replies)';
const OPEN_TAG_RE = new RegExp(
  `^(?:\\\\*<\\s*${TAG_NAME}\\s*\\\\*>|\\\\*&lt;\\s*${TAG_NAME}\\s*&gt;)`,
  'i',
);
const CLOSE_TAG_RE = new RegExp(
  `^(?:\\\\*<\\s*\\\\*/\\s*${TAG_NAME}\\s*\\\\*>|\\\\*&lt;\\s*/\\s*${TAG_NAME}\\s*&gt;)`,
  'i',
);

function matchOpenTagAt(text: string, index: number): number {
  const m = OPEN_TAG_RE.exec(text.slice(index));
  return m ? m[0].length : 0;
}

function matchCloseTagAt(text: string, index: number): number {
  const m = CLOSE_TAG_RE.exec(text.slice(index));
  return m ? m[0].length : 0;
}

const WHOLE_OPEN_TAGS = ['<', '&lt;'].flatMap((open) =>
  ['replies', 'suggestedreplies'].map((name) => `${open}${name}${open === '<' ? '>' : '&gt;'}`),
);

function isPossibleOpenPrefix(tail: string): boolean {
  if (tail === '') return false;
  const plain = tail.toLowerCase().replace(/[\\\s_-]/g, '');
  if (plain === '') return /^\\+$/.test(tail);
  return /^[\\<&]/.test(tail) && WHOLE_OPEN_TAGS.some((tag) => tag.startsWith(plain));
}

function listOf(source: string): unknown[] | null {
  try {
    const parsed: unknown = JSON.parse(source);
    return Array.isArray(parsed) ? parsed : null;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return null;
  }
}

function repliesOf(body: string): { replies: string[]; dropped: number } | null {
  const source = body.trim();
  if (!source.startsWith('[')) return null;
  const items = listOf(source) ?? listOf(`[${(source.match(WHOLE_STRING) ?? []).join(',')}]`) ?? [];
  const sanitized = sanitizeQuickReplies(items);
  const replies = sanitized.ok ? sanitized.replies.slice(0, QUICK_REPLIES_MAX) : [];
  return { replies, dropped: Math.max(0, items.length - replies.length) };
}

function findTailClose(text: string, from: number): { index: number; len: number } | null {
  let inString = false;
  let escaped = false;
  for (let i = from; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    const closeLen = matchCloseTagAt(text, i);
    if (closeLen > 0) return { index: i, len: closeLen };
  }
  return null;
}

function isInsideJsonString(text: string, from: number, target: number): boolean {
  let inString = false;
  let escaped = false;
  for (let i = from; i < target; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') inString = true;
  }
  return inString;
}

function isValidTailOpenAt(text: string, index: number, openLen: number): boolean {
  const after = text.slice(index + openLen).trimStart();
  return after === '' || after.startsWith('[');
}

interface CodeScanState {
  inInlineCode: boolean;
  fenceChar: '`' | '~' | null;
  fenceLen: number;
  atLineStart: boolean;
}

function initialCodeState(): CodeScanState {
  return { inInlineCode: false, fenceChar: null, fenceLen: 0, atLineStart: true };
}

function cloneCodeState(s: CodeScanState): CodeScanState {
  return { ...s };
}

function isInCode(s: CodeScanState): boolean {
  return s.fenceChar !== null || s.inInlineCode;
}

function tryConsumeFence(text: string, index: number, state: CodeScanState): number {
  if (!state.atLineStart || state.inInlineCode) return 0;
  let pos = index;
  while (pos < text.length && pos - index < 3 && text[pos] === ' ') pos += 1;
  const ch = text[pos];
  if (ch !== '`' && ch !== '~') return 0;
  let end = pos;
  while (end < text.length && text[end] === ch) end += 1;
  const run = end - pos;
  if (run < 3) return 0;
  if (state.fenceChar === null) {
    state.fenceChar = ch;
    state.fenceLen = run;
    state.atLineStart = false;
    return end - index;
  }
  if (state.fenceChar === ch && run >= state.fenceLen) {
    state.fenceChar = null;
    state.fenceLen = 0;
    state.atLineStart = false;
    return end - index;
  }
  return 0;
}

function advanceCodeChar(text: string, index: number, state: CodeScanState): number {
  const fenceAdvance = tryConsumeFence(text, index, state);
  if (fenceAdvance > 0) return fenceAdvance;
  const ch = text[index];
  if (ch === '\n') {
    state.atLineStart = true;
    return 1;
  }
  if (ch !== ' ' && ch !== '\t') state.atLineStart = false;
  if (state.fenceChar === null && ch === '`') {
    state.inInlineCode = !state.inInlineCode;
  }
  return 1;
}

function advanceCodeState(state: CodeScanState, text: string): CodeScanState {
  const next = cloneCodeState(state);
  let i = 0;
  while (i < text.length) {
    i += advanceCodeChar(text, i, next);
  }
  return next;
}

function heldFrom(text: string, initial: CodeScanState): { at: number; endState: CodeScanState } {
  const state = cloneCodeState(initial);
  let lastOpen = -1;
  let lastOpenLen = 0;
  let stateBeforeLastOpen = cloneCodeState(initial);
  let i = 0;
  while (i < text.length) {
    if (!isInCode(state)) {
      const openLen = matchOpenTagAt(text, i);
      if (openLen > 0 && isValidTailOpenAt(text, i, openLen)) {
        const close = findTailClose(text, i + openLen);
        if (close !== null) {
          const end = close.index + close.len;
          if (text.slice(end).trim() === '') return { at: i, endState: cloneCodeState(state) };
          i = end;
          continue;
        }
        if (lastOpen < 0 || !isInsideJsonString(text, lastOpen + lastOpenLen, i)) {
          lastOpen = i;
          lastOpenLen = openLen;
          stateBeforeLastOpen = cloneCodeState(state);
          i += openLen;
          continue;
        }
      }
    }
    i += advanceCodeChar(text, i, state);
  }
  if (lastOpen >= 0) return { at: lastOpen, endState: stateBeforeLastOpen };
  if (!isInCode(state)) {
    const maxHold = Math.min(text.length, 32);
    for (let size = maxHold; size > 0; size -= 1) {
      const suffix = text.slice(text.length - size);
      if (isPossibleOpenPrefix(suffix)) {
        // Recompute code state up to hold point cleanly.
        return {
          at: text.length - size,
          endState: advanceCodeState(initial, text.slice(0, text.length - size)),
        };
      }
    }
  }
  return { at: text.length, endState: state };
}

export function createRepliesTailReader(): RepliesTailReader {
  let held = '';
  let codeState = initialCodeState();
  let replies: string[] = [];
  let droppedCount = 0;

  const release = (): string => {
    const { at, endState } = heldFrom(held, codeState);
    const visible = held.slice(0, at);
    held = held.slice(at);
    codeState = endState;
    return visible;
  };

  return {
    push(delta) {
      held += delta;
      let visible = release();
      while (held.length > 0) {
        const openLen = matchOpenTagAt(held, 0);
        if (openLen === 0) break;
        const close = findTailClose(held, openLen);
        if (close === null) break;
        const end = close.index + close.len;
        if (held.slice(end).trim() === '' && repliesOf(held.slice(openLen, close.index))) break;
        const emitted = held.slice(0, end);
        visible += emitted;
        codeState = advanceCodeState(codeState, emitted);
        held = held.slice(end);
        visible += release();
      }
      if (visible.trim() !== '') replies = [];
      return visible;
    },
    flush() {
      const openLen = matchOpenTagAt(held, 0);
      if (openLen === 0) {
        const rest = held;
        held = '';
        codeState = initialCodeState();
        return rest;
      }
      const close = findTailClose(held, openLen);
      const found = repliesOf(held.slice(openLen, close === null ? undefined : close.index));
      const rest = found === null ? held : '';
      replies = found?.replies ?? [];
      droppedCount = found?.dropped ?? 0;
      held = '';
      codeState = initialCodeState();
      return rest;
    },
    take() {
      const taken = replies;
      replies = [];
      return taken;
    },
    takeDroppedCount() {
      const dropped = droppedCount;
      droppedCount = 0;
      return dropped;
    },
    reset() {
      held = '';
      codeState = initialCodeState();
      replies = [];
      droppedCount = 0;
    },
  };
}

export interface ExtractedRepliesTail {
  readonly text: string;
  readonly suggestedReplies: string[];
  readonly droppedCount: number;
}

export function extractRepliesTail(text: string): ExtractedRepliesTail {
  const reader = createRepliesTailReader();
  const visible = reader.push(text) + reader.flush();
  return {
    text: visible,
    suggestedReplies: reader.take(),
    droppedCount: reader.takeDroppedCount(),
  };
}

export function withoutRepliesTail(text: string): string {
  return extractRepliesTail(text).text;
}
