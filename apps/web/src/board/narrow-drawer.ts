import { useEffect, useSyncExternalStore } from 'react';

const listeners = new Set<() => void>();
let openNow = false;

export function setDrawerOpen(next: boolean): void {
  if (openNow === next) return;
  openNow = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useDrawerOpen(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => openNow,
    () => false,
  );
}

export function useNarrowDrawerOpen(narrow: boolean): boolean {
  const open = useDrawerOpen();
  useEffect(() => {
    if (!narrow && open) setDrawerOpen(false);
  }, [narrow, open]);
  return open && narrow;
}
