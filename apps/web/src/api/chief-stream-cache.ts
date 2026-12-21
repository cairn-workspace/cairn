import type { ChiefPendingMessage } from '@cairn/shared';

export const MAX_CHIEF_STREAM_MEMO_ENTRIES = 16;

export function createChiefStreamMemo<TMessage extends object, TResult>() {
  const cache = new WeakMap<readonly TMessage[], Map<string, TResult>>();
  return (
    messages: readonly TMessage[],
    pendingIds: ReadonlyMap<string, ChiefPendingMessage['state']>,
    opening: boolean,
    compute: () => TResult,
  ): TResult => {
    let cacheKey = opening ? '1:' : '0:';
    if (pendingIds.size > 0) {
      const parts: string[] = [];
      for (const [id, state] of pendingIds) parts.push(`${id}=${state}`);
      cacheKey += parts.join(',');
    }
    let byKey = cache.get(messages);
    const cached = byKey?.get(cacheKey);
    if (cached !== undefined && byKey !== undefined) {
      byKey.delete(cacheKey);
      byKey.set(cacheKey, cached);
      return cached;
    }
    const result = compute();
    if (byKey === undefined) {
      byKey = new Map();
      cache.set(messages, byKey);
    }
    while (byKey.size >= MAX_CHIEF_STREAM_MEMO_ENTRIES) {
      const oldest = byKey.keys().next().value;
      if (oldest === undefined) break;
      byKey.delete(oldest);
    }
    byKey.set(cacheKey, result);
    return result;
  };
}
