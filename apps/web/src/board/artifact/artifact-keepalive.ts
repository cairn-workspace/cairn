import { artifactKindOf, attachmentExtOf } from '@cairn/shared';
import type { FileTarget } from '../file-pane.js';

export const MAX_KEEP_ALIVE_ARTIFACTS = 3;

export function isKeepAliveArtifactTarget(target: FileTarget): boolean {
  if (artifactKindOf(target.name) === 'page') return true;
  const ext = attachmentExtOf(target.key).toLowerCase();
  return ext === 'html' || ext === 'htm';
}

export interface KeepAliveArtifactPool {
  readonly items: readonly FileTarget[];
  readonly order: readonly string[];
}

export const EMPTY_KEEP_ALIVE_POOL: KeepAliveArtifactPool = { items: [], order: [] };

export function upsertKeepAliveArtifact(
  pool: KeepAliveArtifactPool,
  target: FileTarget,
  limit = MAX_KEEP_ALIVE_ARTIFACTS,
): KeepAliveArtifactPool {
  const inItems = pool.items.some((item) => item.key === target.key);
  const alreadyMru = inItems && pool.order[pool.order.length - 1] === target.key;
  if (alreadyMru) return pool;

  const nextOrderBase = pool.order.filter((key) => key !== target.key);
  const fullOrder = [...nextOrderBase, target.key];

  if (inItems) {
    return { items: pool.items, order: fullOrder };
  }

  let nextItems = [...pool.items, target];
  let nextOrder = fullOrder;
  while (nextItems.length > limit && nextOrder.length > 0) {
    const oldestKey = nextOrder[0];
    nextOrder = nextOrder.slice(1);
    if (oldestKey !== undefined) {
      nextItems = nextItems.filter((item) => item.key !== oldestKey);
    }
  }
  return { items: nextItems, order: nextOrder };
}

export function evictKeepAliveArtifact(
  pool: KeepAliveArtifactPool,
  key: string,
): KeepAliveArtifactPool {
  if (!pool.items.some((item) => item.key === key)) return pool;
  return {
    items: pool.items.filter((item) => item.key !== key),
    order: pool.order.filter((entryKey) => entryKey !== key),
  };
}

export function keepOnlyKeepAliveArtifact(
  pool: KeepAliveArtifactPool,
  key: string,
): KeepAliveArtifactPool {
  const match = pool.items.find((item) => item.key === key);
  if (match === undefined) return EMPTY_KEEP_ALIVE_POOL;
  if (pool.items.length === 1 && pool.items[0]?.key === key) return pool;
  return { items: [match], order: [key] };
}
