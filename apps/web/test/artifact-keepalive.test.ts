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

import { computeInlineKeepAliveRect } from '../src/board/artifact/inline-html-keepalive.js';

describe('inline HTML keep-alive viewport geometry & clipping', () => {
  test('computes relative translation and clips against scroll container without overlapping chrome', () => {
    const hostRect = { top: 0, left: 240, right: 1440, bottom: 900, width: 1200, height: 900 };
    const clipRect = { top: 56, left: 240, right: 1440, bottom: 820, width: 1200, height: 764 };

    const geom = computeInlineKeepAliveRect(
      { top: 20, left: 400, right: 1168, bottom: 860, width: 768, height: 840 },
      clipRect,
      hostRect,
    );
    expect(geom.visible).toBe(true);
    expect(geom.top).toBe(20);
    expect(geom.left).toBe(160);
    expect(geom.clipTop).toBe(36);
    expect(geom.clipBottom).toBe(40);
    expect(geom.clipLeft).toBe(0);
    expect(geom.clipRight).toBe(0);

    const offscreen = computeInlineKeepAliveRect(
      { top: -600, left: 400, right: 1168, bottom: -40, width: 768, height: 560 },
      clipRect,
      hostRect,
    );
    expect(offscreen.visible).toBe(false);

    const collapsed = computeInlineKeepAliveRect(
      { top: 100, left: 400, right: 400, bottom: 660, width: 0, height: 560 },
      clipRect,
      hostRect,
    );
    expect(collapsed.visible).toBe(false);
  });
});

import { buildInlineKeepAliveClipPath } from '../src/board/artifact/inline-html-keepalive.js';

describe('inline HTML keep-alive controls cutout clip-path', () => {
  test('cuts out top-right floating controls region using evenodd polygon while falling back to inset when absent', () => {
    const geom = {
      visible: true,
      top: 40,
      left: 100,
      width: 600,
      height: 560,
      clipTop: 0,
      clipRight: 0,
      clipBottom: 20,
      clipLeft: 0,
    };
    expect(buildInlineKeepAliveClipPath(geom, null)).toBe('inset(0px 0px 20px 0px)');
    const cut = buildInlineKeepAliveClipPath(geom, {
      top: 12,
      left: 556,
      right: 588,
      bottom: 44,
      width: 32,
      height: 32,
    });
    expect(cut.startsWith('polygon(evenodd,')).toBe(true);
    expect(cut).toContain('554px 10px');
    expect(cut).toContain('590px 46px');
  });
});
