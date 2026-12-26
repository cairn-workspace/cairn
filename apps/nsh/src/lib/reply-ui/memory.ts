import { type Signal, signal } from "nsh";
import type { UiHost } from "./evaluate";
import type { OpenFileOptions, ReplyHostActions, ReplyToastTone } from "./host-actions";

interface ReplyMemory {
  id: string;
  sessionKey: string;
  cells: Map<string, Signal<unknown>>;
  dirty: Set<string>;
  touchedAt: number;
  text: string;
}

export const LIVE_REPLY = "live";

const DEFAULT_SESSION = "default";
const SAME_START = 160;
const MAX_BACKFLOW_CHARS = 600;
const memories = new Map<string, ReplyMemory>();
const latestMessageBySession = new Map<string, string>();
let touchSeq = 0;

function memoryKey(sessionKey: string, id: string): string {
  return `${sessionKey}::${id}`;
}

export function memoryOf(id: string, text: string, sessionKey = DEFAULT_SESSION): ReplyMemory {
  const liveKey = memoryKey(sessionKey, LIVE_REPLY);
  const key = memoryKey(sessionKey, id);
  const live = memories.get(liveKey);
  let memory = memories.get(key);
  if (memory && id === LIVE_REPLY && !text.startsWith(memory.text.slice(0, SAME_START))) memory = undefined;
  if (!memory && live && id !== LIVE_REPLY && live.text && text.startsWith(live.text.slice(0, SAME_START))) {
    memory = live;
    memory.id = id;
    memories.delete(liveKey);
  }
  if (!memory) {
    memory = { id, sessionKey, cells: new Map(), dirty: new Set(), touchedAt: 0, text };
  }
  memory.text = text;
  memories.set(key, memory);
  const previousLatest = latestMessageBySession.get(sessionKey);
  if (previousLatest && previousLatest !== id && !(previousLatest === LIVE_REPLY && id !== LIVE_REPLY)) {
    for (const entry of memories.values()) {
      if (entry.sessionKey === sessionKey && entry.id !== id) {
        entry.dirty.clear();
        entry.touchedAt = 0;
      }
    }
  }
  latestMessageBySession.set(sessionKey, id);
  return memory;
}

function clearDirty(memory: ReplyMemory) {
  memory.dirty.clear();
  memory.touchedAt = 0;
}

function formatSlotValue(value: unknown): string {
  if (typeof value === "string") return value.length > 80 ? `${value.slice(0, 77)}...` : value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value === null || value === undefined) return String(value);
  try {
    const encoded = JSON.stringify(value);
    return encoded.length > 80 ? `${encoded.slice(0, 77)}...` : encoded;
  } catch {
    return String(value);
  }
}

export function consumeDirtyReplyContext(sessionKey = DEFAULT_SESSION): string | null {
  const latestId = latestMessageBySession.get(sessionKey);
  let latest: ReplyMemory | null = null;
  for (const entry of memories.values()) {
    if (entry.sessionKey !== sessionKey || entry.dirty.size === 0) continue;
    if (latestId && entry.id !== latestId) {
      clearDirty(entry);
      continue;
    }
    if (!latest || entry.touchedAt > latest.touchedAt) latest = entry;
  }
  if (!latest) return null;
  const pairs: string[] = [];
  for (const name of latest.dirty) {
    const cell = latest.cells.get(name);
    if (!cell) continue;
    pairs.push(`${name}=${formatSlotValue(cell())}`);
  }
  clearDirty(latest);
  if (pairs.length === 0) return null;
  const summary = pairs.join(", ").slice(0, MAX_BACKFLOW_CHARS);
  return `[ReplyUi state: ${summary}]`;
}

export function clearReplyMemoriesForTest() {
  memories.clear();
  latestMessageBySession.clear();
  touchSeq = 0;
}

export function hostOf(
  memory: () => ReplyMemory,
  rendering: () => boolean,
  actionsOrAsk: ((text: string) => void) | ReplyHostActions,
): UiHost {
  const actions: ReplyHostActions = typeof actionsOrAsk === "function" ? { draft: actionsOrAsk } : actionsOrAsk;
  const runDraft = (text: string) => {
    if (rendering()) return;
    clearDirty(memory());
    actions.draft(text);
  };
  return {
    state(name, initial) {
      const mem = memory();
      let cell = mem.cells.get(name);
      if (!cell) {
        cell = signal(initial());
        mem.cells.set(name, cell);
      }
      const kept = cell;
      return [
        kept(),
        (next) => {
          if (rendering()) return;
          const prev = kept();
          const resolved = typeof next === "function" ? (next as (v: unknown) => unknown)(prev) : next;
          kept.set(resolved);
          if (!Object.is(prev, resolved)) {
            const current = memory();
            current.dirty.add(name);
            current.touchedAt = ++touchSeq;
          }
        },
      ];
    },
    ask: runDraft,
    draft: runDraft,
    send: (text: string) => {
      if (rendering()) return;
      clearDirty(memory());
      actions.send?.(text);
    },
    copy: (text: string) => {
      if (!rendering()) actions.copy?.(text);
    },
    openFile: (path: string, options?: OpenFileOptions) => {
      if (!rendering()) actions.openFile?.(path, options);
    },
    openTask: (todoId: string) => {
      if (!rendering()) actions.openTask?.(todoId);
    },
    download: (filename: string, content: string) => {
      if (!rendering()) actions.download?.(filename, content);
    },
    toast: (message: string, tone?: ReplyToastTone) => {
      if (!rendering()) actions.toast?.(message, tone);
    },
    openPreview: (target: string) => {
      if (!rendering()) actions.openPreview?.(target);
    },
  };
}
