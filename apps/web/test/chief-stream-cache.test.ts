import type { ChiefPendingMessage } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import {
  createChiefStreamMemo,
  MAX_CHIEF_STREAM_MEMO_ENTRIES,
} from '../src/api/chief-stream-cache.js';

describe('createChiefStreamMemo bounded cache (#5741)', () => {
  test('reuses cached result for identical messages and pendingIds while bounding map growth under churn', () => {
    const memo = createChiefStreamMemo<{ id: string }, { key: number }>();
    const messages = [{ id: 'm1' }];
    let computes = 0;

    const firstPending = new Map<string, ChiefPendingMessage['state']>([['p-0', 'queued']]);
    const r1 = memo(messages, firstPending, false, () => ({ key: ++computes }));
    const r2 = memo(messages, firstPending, false, () => ({ key: ++computes }));
    expect(r2).toBe(r1);
    expect(computes).toBe(1);

    for (let i = 1; i <= MAX_CHIEF_STREAM_MEMO_ENTRIES + 20; i += 1) {
      const pending = new Map<string, ChiefPendingMessage['state']>([[`p-${i}`, 'queued']]);
      memo(messages, pending, false, () => ({ key: ++computes }));
    }

    const r1AfterEviction = memo(messages, firstPending, false, () => ({ key: ++computes }));
    expect(r1AfterEviction).not.toBe(r1);
    expect(computes).toBe(MAX_CHIEF_STREAM_MEMO_ENTRIES + 22);
  });

  test('keeps recently accessed entries warm via LRU touch', () => {
    const memo = createChiefStreamMemo<{ id: string }, { tag: string }>();
    const messages = [{ id: 'm1' }];
    let computes = 0;

    const hotPending = new Map<string, ChiefPendingMessage['state']>([['hot', 'queued']]);
    const hotResult = memo(messages, hotPending, false, () => {
      computes += 1;
      return { tag: 'hot' };
    });

    for (let i = 0; i < MAX_CHIEF_STREAM_MEMO_ENTRIES - 1; i += 1) {
      const pending = new Map<string, ChiefPendingMessage['state']>([[`k-${i}`, 'queued']]);
      memo(messages, pending, false, () => {
        computes += 1;
        return { tag: `k-${i}` };
      });
    }

    expect(memo(messages, hotPending, false, () => ({ tag: 'recomputed' }))).toBe(hotResult);

    const extra = new Map<string, ChiefPendingMessage['state']>([['extra', 'queued']]);
    memo(messages, extra, false, () => {
      computes += 1;
      return { tag: 'extra' };
    });

    expect(memo(messages, hotPending, false, () => ({ tag: 'recomputed' }))).toBe(hotResult);
    expect(computes).toBe(MAX_CHIEF_STREAM_MEMO_ENTRIES + 1);
  });
});
