import { useSyncExternalStore } from 'react';

// The sheet title row the folded sidebar lends its toolbar to (direction A): on the rail the traffic lights take the top,
// so toggle, search and new move to the start of the title row of the sheet in front. A sheet registers its slot while
// it is the one on screen; the latest registered slot wins.
const slotListeners = new Set<() => void>();
let toolbarSlots: readonly HTMLElement[] = [];

function emitSlots(): void {
  for (const listener of slotListeners) listener();
}

export function registerSheetToolbarSlot(slot: HTMLElement | null): (() => void) | undefined {
  if (slot === null) return undefined;
  toolbarSlots = [...toolbarSlots, slot];
  emitSlots();
  return () => {
    toolbarSlots = toolbarSlots.filter((entry) => entry !== slot);
    emitSlots();
  };
}

function subscribeSlots(listener: () => void): () => void {
  slotListeners.add(listener);
  return () => slotListeners.delete(listener);
}

export function useSheetToolbarSlot(): HTMLElement | null {
  return useSyncExternalStore(
    subscribeSlots,
    () => toolbarSlots.at(-1) ?? null,
    () => null,
  );
}
