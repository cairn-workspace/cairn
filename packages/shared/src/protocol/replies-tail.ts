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

function isValidTailOpenAt(text: string, index: number): boolean {
  const after = text.slice(index + REPLIES_TAIL_OPEN.length).trimStart();
  return after === '' || after.startsWith('[');
}

function heldFrom(text: string, initialInCode: boolean): { at: number; endInCode: boolean } {
  let inCode = initialInCode;
  let lastOpen = -1;
  let codeBeforeLastOpen = initialInCode;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '`') {
      inCode = !inCode;
      continue;
    }
    if (inCode) continue;
    if (text.startsWith(REPLIES_TAIL_OPEN, i) && isValidTailOpenAt(text, i)) {
      const close = findTailClose(text, i + REPLIES_TAIL_OPEN.length);
      if (close >= 0) {
        const end = close + REPLIES_TAIL_CLOSE.length;
        if (text.slice(end).trim() === '') return { at: i, endInCode: inCode };
        i = end - 1;
        continue;
      }
      if (lastOpen < 0 || !isInsideJsonString(text, lastOpen + REPLIES_TAIL_OPEN.length, i)) {
        lastOpen = i;
        codeBeforeLastOpen = inCode;
      }
    }
  }
  if (lastOpen >= 0) return { at: lastOpen, endInCode: codeBeforeLastOpen };
  if (!inCode) {
    for (let size = Math.min(REPLIES_TAIL_OPEN.length - 1, text.length); size > 0; size -= 1) {
      if (REPLIES_TAIL_OPEN.startsWith(text.slice(-size))) {
        return { at: text.length - size, endInCode: inCode };
      }
    }
  }
  return { at: text.length, endInCode: inCode };
}

function advanceCodeState(inCode: boolean, text: string): boolean {
  let next = inCode;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '`') next = !next;
  }
  return next;
}

export function createRepliesTailReader(): RepliesTailReader {
  let held = '';
  let inCode = false;
  let replies: string[] = [];
  let droppedCount = 0;

  const release = (): string => {
    const { at, endInCode } = heldFrom(held, inCode);
    const visible = held.slice(0, at);
    held = held.slice(at);
    inCode = endInCode;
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
        inCode = advanceCodeState(inCode, emitted);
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
        inCode = false;
        return rest;
      }
      const close = findTailClose(held, REPLIES_TAIL_OPEN.length);
      const found = repliesOf(held.slice(REPLIES_TAIL_OPEN.length, close < 0 ? undefined : close));
      const rest = found === null ? held : '';
      replies = found?.replies ?? [];
      droppedCount = found?.dropped ?? 0;
      held = '';
      inCode = false;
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
      inCode = false;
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
