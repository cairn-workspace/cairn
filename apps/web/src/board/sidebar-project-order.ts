import { useSyncExternalStore } from 'react';
import { safeLocalStorage, safeSetItem } from '../safe-storage.js';

const orderListeners = new Set<() => void>();

export const SIDEBAR_PROJECT_ORDER_KEY = 'cairn.sidebar-project-order';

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

export function applySidebarProjectOrder<T extends { id: string }>(
  items: readonly T[],
  order: readonly string[],
): T[] {
  if (order.length === 0 || items.length <= 1) return [...items];
  const rank = new Map<string, number>();
  for (let i = 0; i < order.length; i += 1) {
    const id = order[i];
    if (id !== undefined) rank.set(id, i);
  }
  return [...items]
    .map((item, index) => ({ item, index, pos: rank.get(item.id) }))
    .sort((a, b) => {
      if (a.pos !== undefined && b.pos !== undefined) return a.pos - b.pos;
      if (a.pos !== undefined) return -1;
      if (b.pos !== undefined) return 1;
      return a.index - b.index;
    })
    .map((entry) => entry.item);
}
