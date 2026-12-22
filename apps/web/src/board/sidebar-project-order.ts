import { SIDEBAR_PROJECT_ORDER_KEY } from '@cairn/shared/sidebar-project-order';
import { useSyncExternalStore } from 'react';
import { safeLocalStorage, safeSetItem } from '../safe-storage.js';

const orderListeners = new Set<() => void>();

function readStoredOrder(): readonly string[] {
  try {
    const raw = safeLocalStorage()?.getItem(SIDEBAR_PROJECT_ORDER_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((id): id is string => typeof id === 'string' && id.length > 0)
      : [];
  } catch (error) {
    console.debug('cairn: failed reading sidebar project order', error);
    return [];
  }
}

let cachedOrder: readonly string[] = readStoredOrder();

export function writeSidebarProjectOrder(nextOrder: readonly string[]): void {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const id of nextOrder) {
    if (id !== '' && !seen.has(id)) {
      seen.add(id);
      unique.push(id);
    }
  }
  cachedOrder = unique;
  safeSetItem(SIDEBAR_PROJECT_ORDER_KEY, JSON.stringify(unique));
  for (const listener of orderListeners) listener();
}

function subscribeOrder(listener: () => void): () => void {
  orderListeners.add(listener);
  return () => orderListeners.delete(listener);
}

export function useSidebarProjectOrder(): readonly string[] {
  return useSyncExternalStore(
    subscribeOrder,
    () => cachedOrder,
    () => cachedOrder,
  );
}
