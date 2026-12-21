import { useLayoutEffect, useSyncExternalStore } from 'react';

let backgroundInertDepth = 0;
const backgroundInertListeners = new Set<() => void>();

function notifyBackgroundInert(): void {
  for (const listener of backgroundInertListeners) listener();
}

function subscribeBackgroundInert(listener: () => void): () => void {
  backgroundInertListeners.add(listener);
  return () => {
    backgroundInertListeners.delete(listener);
  };
}

function getBackgroundInertSnapshot(): boolean {
  return backgroundInertDepth > 0;
}

export function useBackgroundInert(): boolean {
  return useSyncExternalStore(subscribeBackgroundInert, getBackgroundInertSnapshot, () => false);
}

export function usePublishBackgroundInert(inert: boolean): void {
  useLayoutEffect(() => {
    if (!inert) return;
    backgroundInertDepth += 1;
    notifyBackgroundInert();
    return () => {
      backgroundInertDepth = Math.max(0, backgroundInertDepth - 1);
      notifyBackgroundInert();
    };
  }, [inert]);
}
