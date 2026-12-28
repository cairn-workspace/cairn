import { QUICK_REPLIES_MAX, sanitizeQuickReplies } from '../records/quick-replies.js';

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
  const seen = new Set<string>();
  const replies: string[] = [];
  for (const item of items.slice(0, QUICK_REPLIES_MAX)) {
    const one = sanitizeQuickReplies([item]);
    if (!one.ok) continue;
    for (const reply of one.replies) {
      const key = reply.toLocaleLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      replies.push(reply);
    }
  }
  return { replies, dropped: Math.max(0, items.length - replies.length) };
}

function findTailClose(text: string, from: number): number {
  let inString = false;
  let escaped = false;
  for (let i = from; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (ch === '\n' || ch === '\r') {
        return -1;
      } else if (escaped) {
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
    if (text.startsWith(REPLIES_TAIL_OPEN, i) && isValidTailOpenAt(text, i)) {
      return -1;
    }
    if (text.startsWith(REPLIES_TAIL_CLOSE, i)) return i;
  }
  return -1;
}

function isInsideJsonString(text: string, from: number, target: number): boolean {
  let inString = false;
  let escaped = false;
  for (let i = from; i < target; i += 1) {
    const ch = text[i];
    if (inString) {
      if (ch === '\n' || ch === '\r') {
        inString = false;
        escaped = false;
      } else if (escaped) {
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

function isValidTailOpenAt(text: string, index: number): boolean {
  const after = text.slice(index + REPLIES_TAIL_OPEN.length).trimStart();
  return after === '' || after.startsWith('[');
}

interface CodeState {
  fenceLen: number;
  inlineTicks: number;
  atLineStart: boolean;
  lineIndent: number;
  lineBlank: boolean;
}

const initialCodeState = (): CodeState => ({
  fenceLen: 0,
  inlineTicks: 0,
  atLineStart: true,
  lineIndent: 0,
  lineBlank: true,
});

const cloneCodeState = (state: CodeState): CodeState => ({ ...state });

function tickRunLength(text: string, from: number): number {
  let end = from;
  while (end < text.length && text[end] === '`') end += 1;
  return end - from;
}

function stepNormalChar(state: CodeState, ch: string): void {
  if (ch === '\n' || ch === '\r') {
    if (ch === '\n' && state.lineBlank && state.inlineTicks > 0) {
      state.inlineTicks = 0;
    }
    state.atLineStart = true;
    state.lineIndent = 0;
    state.lineBlank = true;
    return;
  }
  if (state.atLineStart && ch === ' ') {
    state.lineIndent += 1;
    return;
  }
  state.atLineStart = false;
  if (ch !== ' ' && ch !== '\t') {
    state.lineBlank = false;
  }
}

function isPlainText(state: CodeState): boolean {
  return state.fenceLen === 0 && state.inlineTicks === 0;
}

function heldFrom(text: string, initial: CodeState): { at: number; endState: CodeState } {
  const state = cloneCodeState(initial);
  let lastOpen = -1;
  let stateBeforeLastOpen = cloneCodeState(initial);
  let holdAt = -1;
  let stateAtHold = cloneCodeState(initial);
  const recordHold = (at: number) => {
    if (holdAt < 0) {
      holdAt = at;
      stateAtHold = cloneCodeState(state);
    }
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === undefined) break;
    if (ch === '`') {
      const runLen = tickRunLength(text, i);
      const runEnd = i + runLen;
      // Hold trailing backtick runs so fenced openers/closers aren't split across chunks.
      if (runEnd === text.length && lastOpen < 0) {
        recordHold(i);
        break;
      }

      if (state.fenceLen > 0) {
        if (state.atLineStart && state.lineIndent <= 3 && runLen >= state.fenceLen) {
          let p = runEnd;
          while (p < text.length && (text[p] === ' ' || text[p] === '\t')) p += 1;
          if (p === text.length) {
            if (lastOpen < 0) {
              recordHold(i);
              break;
            }
          } else if (text[p] === '\n' || text[p] === '\r') {
            state.fenceLen = 0;
            state.atLineStart = false;
            state.lineBlank = false;
            i = runEnd - 1;
            continue;
          }
        }
        state.atLineStart = false;
        state.lineBlank = false;
        i = runEnd - 1;
        continue;
      }

      if (state.inlineTicks > 0) {
        if (runLen === state.inlineTicks) {
          state.inlineTicks = 0;
        }
        state.atLineStart = false;
        state.lineBlank = false;
        i = runEnd - 1;
        continue;
      }

      if (state.atLineStart && state.lineIndent <= 3 && runLen >= 3) {
        const nl = text.indexOf('\n', runEnd);
        const cr = text.indexOf('\r', runEnd);
        const eol = nl < 0 ? cr : cr < 0 ? nl : Math.min(nl, cr);
        if (eol < 0) {
          if (lastOpen < 0) {
            recordHold(i);
            break;
          }
          state.inlineTicks = runLen;
          state.atLineStart = false;
          state.lineBlank = false;
          i = runEnd - 1;
          continue;
        }
        const info = text.slice(runEnd, eol);
        if (!info.includes('`')) {
          state.fenceLen = runLen;
          state.atLineStart = false;
          state.lineBlank = false;
          i = eol - 1;
          continue;
        }
      }

      state.inlineTicks = runLen;
      state.atLineStart = false;
      state.lineBlank = false;
      i = runEnd - 1;
      continue;
    }

    if (isPlainText(state) && text.startsWith(REPLIES_TAIL_OPEN, i) && isValidTailOpenAt(text, i)) {
      const close = findTailClose(text, i + REPLIES_TAIL_OPEN.length);
      if (close >= 0) {
        const end = close + REPLIES_TAIL_CLOSE.length;
        if (text.slice(end).trim() === '') return { at: i, endState: state };
        const skipped = text.slice(i, end);
        advanceCodeState(state, skipped);
        i = end - 1;
        continue;
      }
      if (lastOpen < 0 || !isInsideJsonString(text, lastOpen + REPLIES_TAIL_OPEN.length, i)) {
        lastOpen = i;
        stateBeforeLastOpen = cloneCodeState(state);
      }
    }

    stepNormalChar(state, ch);
  }

  if (lastOpen >= 0) return { at: lastOpen, endState: stateBeforeLastOpen };
  if (holdAt >= 0) return { at: holdAt, endState: stateAtHold };
  if (isPlainText(state)) {
    for (let size = Math.min(REPLIES_TAIL_OPEN.length - 1, text.length); size > 0; size -= 1) {
      if (REPLIES_TAIL_OPEN.startsWith(text.slice(-size))) {
        return { at: text.length - size, endState: state };
      }
    }
  }
  return { at: text.length, endState: state };
}

function advanceCodeState(state: CodeState, text: string): void {
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === undefined) break;
    if (ch === '`') {
      const runLen = tickRunLength(text, i);
      const runEnd = i + runLen;

      if (state.fenceLen > 0) {
        if (state.atLineStart && state.lineIndent <= 3 && runLen >= state.fenceLen) {
          let p = runEnd;
          while (p < text.length && (text[p] === ' ' || text[p] === '\t')) p += 1;
          if (p < text.length && (text[p] === '\n' || text[p] === '\r')) {
            state.fenceLen = 0;
          }
        }
        state.atLineStart = false;
        state.lineBlank = false;
        i = runEnd - 1;
        continue;
      }

      if (state.inlineTicks > 0) {
        if (runLen === state.inlineTicks) {
          state.inlineTicks = 0;
        }
        state.atLineStart = false;
        state.lineBlank = false;
        i = runEnd - 1;
        continue;
      }

      if (state.atLineStart && state.lineIndent <= 3 && runLen >= 3) {
        const nl = text.indexOf('\n', runEnd);
        const cr = text.indexOf('\r', runEnd);
        const eol = nl < 0 ? cr : cr < 0 ? nl : Math.min(nl, cr);
        if (eol >= 0 && !text.slice(runEnd, eol).includes('`')) {
          state.fenceLen = runLen;
          state.atLineStart = false;
          state.lineBlank = false;
          i = eol - 1;
          continue;
        }
      }

      state.inlineTicks = runLen;
      state.atLineStart = false;
      state.lineBlank = false;
      i = runEnd - 1;
      continue;
    }

    stepNormalChar(state, ch);
  }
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
      while (held.startsWith(REPLIES_TAIL_OPEN)) {
        const close = findTailClose(held, REPLIES_TAIL_OPEN.length);
        if (close < 0) break;
        const end = close + REPLIES_TAIL_CLOSE.length;
        if (held.slice(end).trim() === '' && repliesOf(held.slice(REPLIES_TAIL_OPEN.length, close)))
          break;
        const emitted = held.slice(0, end);
        visible += emitted;
        advanceCodeState(codeState, emitted);
        held = held.slice(end);
        visible += release();
      }
      if (visible.trim() !== '') replies = [];
      return visible;
    },
    flush() {
      if (!held.startsWith(REPLIES_TAIL_OPEN)) {
        const rest = held;
        held = '';
        codeState = initialCodeState();
        return rest;
      }
      const close = findTailClose(held, REPLIES_TAIL_OPEN.length);
      const found = repliesOf(held.slice(REPLIES_TAIL_OPEN.length, close < 0 ? undefined : close));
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

export function withoutRepliesTail(text: string): string {
  const reader = createRepliesTailReader();
  return reader.push(text) + reader.flush();
}
