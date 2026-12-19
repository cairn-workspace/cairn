import { useSyncExternalStore } from 'react';

const listeners = new Set<() => void>();
let hovered: string | null = null;

function notify() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function hoverTaskRef(todoId: string | null) {
  if (hovered === todoId) return;
  hovered = todoId;
  notify();
}

export function leaveTaskRef(todoId: string) {
  if (hovered !== todoId) return;
  hovered = null;
  notify();
}

export function useTaskRefSignal(todoId: string | undefined): {
  hovered: boolean;
} {
  const read = () => todoId !== undefined && hovered === todoId;
  return { hovered: useSyncExternalStore(subscribe, read, read) };
}
