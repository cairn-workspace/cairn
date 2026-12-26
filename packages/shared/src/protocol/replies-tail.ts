import { QUICK_REPLIES_MAX, sanitizeQuickReplies } from '../records/quick-replies.js';

export const REPLIES_TAIL_OPEN = '<replies>';
export const REPLIES_TAIL_CLOSE = '</replies>';

export interface RepliesTailReader {
  push(delta: string): string;
  flush(): string;
  take(): string[];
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

function repliesOf(body: string): string[] | null {
  const source = body.trim();
  if (!source.startsWith('[')) return null;
  const items = listOf(source) ?? listOf(`[${(source.match(WHOLE_STRING) ?? []).join(',')}]`) ?? [];
  const kept = items.slice(0, QUICK_REPLIES_MAX).flatMap((item) => {
    const one = sanitizeQuickReplies([item]);
    return one.ok ? one.replies : [];
  });
  const unique = sanitizeQuickReplies(kept);
  return unique.ok ? unique.replies : [];
}

function heldFrom(text: string): number {
  const opened = text.indexOf(REPLIES_TAIL_OPEN);
  if (opened >= 0) return opened;
  for (let size = Math.min(REPLIES_TAIL_OPEN.length - 1, text.length); size > 0; size -= 1) {
    if (REPLIES_TAIL_OPEN.startsWith(text.slice(-size))) return text.length - size;
  }
  return text.length;
}

export function createRepliesTailReader(): RepliesTailReader {
  let held = '';
  let replies: string[] = [];

  const release = (): string => {
    const at = heldFrom(held);
    const visible = held.slice(0, at);
    held = held.slice(at);
    return visible;
  };

  return {
    push(delta) {
      held += delta;
      let visible = release();
      while (held.startsWith(REPLIES_TAIL_OPEN)) {
        const afterOpen = held.slice(REPLIES_TAIL_OPEN.length);
        const trimmed = afterOpen.trimStart();
        if (trimmed.length > 0 && !trimmed.startsWith('[')) {
          visible += REPLIES_TAIL_OPEN;
          held = afterOpen;
          visible += release();
          continue;
        }
        const close = held.indexOf(REPLIES_TAIL_CLOSE, REPLIES_TAIL_OPEN.length);
        const nextOpen = held.indexOf(REPLIES_TAIL_OPEN, REPLIES_TAIL_OPEN.length);
        if (nextOpen >= 0 && (close < 0 || nextOpen < close)) {
          visible += held.slice(0, nextOpen);
          held = held.slice(nextOpen);
          continue;
        }
        if (close < 0) break;
        const end = close + REPLIES_TAIL_CLOSE.length;
        if (held.slice(end).trim() === '' && repliesOf(held.slice(REPLIES_TAIL_OPEN.length, close)))
          break;
        visible += held.slice(0, end);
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
        return rest;
      }
      const close = held.indexOf(REPLIES_TAIL_CLOSE);
      const found = repliesOf(held.slice(REPLIES_TAIL_OPEN.length, close < 0 ? undefined : close));
      const rest = found === null ? held : '';
      replies = found ?? [];
      held = '';
      return rest;
    },
    take() {
      const taken = replies;
      replies = [];
      return taken;
    },
    reset() {
      held = '';
      replies = [];
    },
  };
}

export function withoutRepliesTail(text: string): string {
  const reader = createRepliesTailReader();
  return reader.push(text) + reader.flush();
}
