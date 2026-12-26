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
const lastInteractiveBySession = new Map<string, string>();
let activeSessionKey: string | null = null;
let touchSeq = 0;

function memoryKey(sessionKey: string, id: string): string {
  return `${sessionKey}::${id}`;
}

function clearDirty(memory: ReplyMemory) {
  memory.dirty.clear();
  memory.touchedAt = 0;
}

export function clearSessionDirty(sessionKey = DEFAULT_SESSION): void {
  for (const entry of memories.values()) {
    if (entry.sessionKey === sessionKey) clearDirty(entry);
  }
  lastInteractiveBySession.delete(sessionKey);
}

/**
 * Retrieve or create the persistent state container for a rendered ReplyUi card.
 *
 * Intentionally side-effect free with respect to sibling cards and dirty state:
 * scrolling up or re-rendering an older message must never wipe a newer card's
 * dirty edits or hijack `latestMessageBySession`.
 */
export function memoryOf(id: string, text: string, sessionKey = DEFAULT_SESSION): ReplyMemory {
  const liveKey = memoryKey(sessionKey, LIVE_REPLY);
  const key = memoryKey(sessionKey, id);
  const live = memories.get(liveKey);
  let memory = memories.get(key);
  if (memory && id === LIVE_REPLY && !text.startsWith(memory.text.slice(0, SAME_START))) {
    if (lastInteractiveBySession.get(sessionKey) === LIVE_REPLY) {
      lastInteractiveBySession.delete(sessionKey);
    }
    if (latestMessageBySession.get(sessionKey) === LIVE_REPLY) {
      latestMessageBySession.delete(sessionKey);
    }
    memory = undefined;
  }
  if (!memory && live && id !== LIVE_REPLY && live.text && text.startsWith(live.text.slice(0, SAME_START))) {
    memory = live;
    memory.id = id;
    memories.delete(liveKey);
    if (lastInteractiveBySession.get(sessionKey) === LIVE_REPLY) {
      lastInteractiveBySession.set(sessionKey, id);
    }
    if (latestMessageBySession.get(sessionKey) === LIVE_REPLY) {
      latestMessageBySession.set(sessionKey, id);
    }
  }
  if (!memory) {
    memory = { id, sessionKey, cells: new Map(), dirty: new Set(), touchedAt: 0, text };
  }
  memory.text = text;
  memories.set(key, memory);
  return memory;
}

/**
 * Record that a genuinely new assistant reply arrived for `sessionKey`.
 * Expires any pending dirty edits from older cards in that session without
 * affecting sibling sessions or the promoted `LIVE_REPLY` card itself.
 */
export function advanceLatestAssistantMessage(sessionKey: string, id: string): void {
  if (!id) return;
  const previousLatest = latestMessageBySession.get(sessionKey);
  const lastInteractive = lastInteractiveBySession.get(sessionKey);
  if (previousLatest === id || lastInteractive === id) {
    latestMessageBySession.set(sessionKey, id);
    return;
  }
  clearSessionDirty(sessionKey);
  latestMessageBySession.set(sessionKey, id);
}

/**
 * Expire pending dirty feedback from the session the user is leaving.
 * Displayed control values (`cells`) are preserved so returning to a session
 * keeps the card readable without injecting stale edits into a later message.
 */
export function onSessionSwitch(nextSessionKey: string | null): void {
  const next = nextSessionKey || DEFAULT_SESSION;
  if (activeSessionKey && activeSessionKey !== next) {
    clearSessionDirty(activeSessionKey);
  }
  activeSessionKey = next;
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
  const targetId = lastInteractiveBySession.get(sessionKey);
  if (!targetId) return null;
  const target = memories.get(memoryKey(sessionKey, targetId));
  if (!target || target.dirty.size === 0) {
    clearSessionDirty(sessionKey);
    return null;
  }
  const pairs: string[] = [];
  for (const name of target.dirty) {
    const cell = target.cells.get(name);
    if (!cell) continue;
    pairs.push(`${name}=${formatSlotValue(cell())}`);
  }
  clearSessionDirty(sessionKey);
  if (pairs.length === 0) return null;
  const summary = pairs.join(", ").slice(0, MAX_BACKFLOW_CHARS);
  return `[ReplyUi state: ${summary}]`;
}

export function clearReplyMemoriesForTest() {
  memories.clear();
  latestMessageBySession.clear();
  lastInteractiveBySession.clear();
  activeSessionKey = null;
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
    clearSessionDirty(memory().sessionKey);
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
            lastInteractiveBySession.set(current.sessionKey, current.id);
          }
        },
      ];
    },
    ask: runDraft,
    draft: runDraft,
    send: (text: string) => {
      if (rendering()) return;
      clearSessionDirty(memory().sessionKey);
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
