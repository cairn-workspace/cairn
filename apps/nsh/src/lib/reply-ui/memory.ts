import { type Signal, signal } from "nsh";
import type { UiHost } from "./evaluate";

interface ReplyMemory {
  cells: Map<string, Signal<unknown>>;
  text: string;
}

export const LIVE_REPLY = "live";

const SAME_START = 160;
const memories = new Map<string, ReplyMemory>();

export function memoryOf(id: string, text: string): ReplyMemory {
  const live = memories.get(LIVE_REPLY);
  let memory = memories.get(id);
  if (memory && id === LIVE_REPLY && !text.startsWith(memory.text.slice(0, SAME_START))) memory = undefined;
  if (!memory && live && id !== LIVE_REPLY && live.text && text.startsWith(live.text.slice(0, SAME_START))) {
    memory = live;
    memories.delete(LIVE_REPLY);
  }
  if (!memory) memory = { cells: new Map(), text };
  memory.text = text;
  memories.set(id, memory);
  return memory;
}

export function hostOf(memory: () => ReplyMemory, rendering: () => boolean, ask: (text: string) => void): UiHost {
  return {
    state(name, initial) {
      const { cells } = memory();
      let cell = cells.get(name);
      if (!cell) {
        cell = signal(initial());
        cells.set(name, cell);
      }
      const kept = cell;
      return [
        kept(),
        (next) => {
          if (rendering()) return;
          kept.set(typeof next === "function" ? next(kept()) : next);
        },
      ];
    },
    ask: (text) => {
      if (!rendering()) ask(text);
    },
  };
}
