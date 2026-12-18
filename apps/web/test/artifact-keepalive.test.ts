import { describe, expect, test } from 'vitest';
import {
  EMPTY_KEEP_ALIVE_POOL,
  evictKeepAliveArtifact,
  isKeepAliveArtifactTarget,
  keepOnlyKeepAliveArtifact,
  MAX_KEEP_ALIVE_ARTIFACTS,
  upsertKeepAliveArtifact,
} from '../src/board/artifact/artifact-keepalive.js';
import type { FileTarget } from '../src/board/file-pane.js';

const target = (key: string): FileTarget => ({ key, name: `${key}.html` });

describe('artifact panel keep-alive LRU pool', () => {
  test('preserves stable DOM item order while tracking LRU eviction order', () => {
    expect(MAX_KEEP_ALIVE_ARTIFACTS).toBe(3);

    const a = target('a');
    const b = target('b');
    const c = target('c');
    const d = target('d');

    let pool = EMPTY_KEEP_ALIVE_POOL;
    pool = upsertKeepAliveArtifact(pool, a);
    pool = upsertKeepAliveArtifact(pool, b);
    pool = upsertKeepAliveArtifact(pool, c);
    expect(pool.items.map((item) => item.key)).toEqual(['a', 'b', 'c']);
    expect(pool.order).toEqual(['a', 'b', 'c']);

    const sameMru = upsertKeepAliveArtifact(pool, target('c'));
    expect(sameMru).toBe(pool);

    const itemsBeforeTouch = pool.items;
    pool = upsertKeepAliveArtifact(pool, a);
    expect(pool.items).toBe(itemsBeforeTouch);
    expect(pool.order).toEqual(['b', 'c', 'a']);

    pool = upsertKeepAliveArtifact(pool, d);
    expect(pool.items.map((item) => item.key)).toEqual(['a', 'c', 'd']);
    expect(pool.order).toEqual(['c', 'a', 'd']);
  });

  test('evicts explicitly closed tabs and supports keeping only one tab', () => {
    let pool = EMPTY_KEEP_ALIVE_POOL;
    pool = upsertKeepAliveArtifact(pool, target('a'));
    pool = upsertKeepAliveArtifact(pool, target('b'));
    pool = upsertKeepAliveArtifact(pool, target('c'));

    const afterEvict = evictKeepAliveArtifact(pool, 'b');
    expect(afterEvict.items.map((item) => item.key)).toEqual(['a', 'c']);
    expect(afterEvict.order).toEqual(['a', 'c']);
    expect(evictKeepAliveArtifact(pool, 'missing')).toBe(pool);

    const onlyC = keepOnlyKeepAliveArtifact(pool, 'c');
    expect(onlyC.items.map((item) => item.key)).toEqual(['c']);
    expect(onlyC.order).toEqual(['c']);
    expect(keepOnlyKeepAliveArtifact(pool, 'missing')).toEqual(EMPTY_KEEP_ALIVE_POOL);
  });

  test('only caches HTML sandbox targets and skips markdown, log, and binary files', () => {
    expect(isKeepAliveArtifactTarget({ key: 'att-1', name: 'proto.html' })).toBe(true);
    expect(isKeepAliveArtifactTarget({ key: 'team-1/att-1.HTM', name: 'preview' })).toBe(true);
    expect(isKeepAliveArtifactTarget({ key: 'att-2', name: 'report.md' })).toBe(false);
    expect(isKeepAliveArtifactTarget({ key: 'att-3', name: 'build.log' })).toBe(false);
  });
});
