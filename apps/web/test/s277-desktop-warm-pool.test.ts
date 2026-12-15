import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  DEFAULT_WARM_DESKTOP_POOL_LIMIT,
  getDesktopFrameSnapshot,
  saveDesktopFrameSnapshot,
  touchWarmDesktopPool,
} from '../src/board/desktop-live-cache.js';

describe('s277 desktop screen switch snapshot cache and LRU warm pool', () => {
  test('Layer 1: browser-memory snapshot cache stores and retrieves last canvas frame per computerId with LRU eviction', () => {
    expect(getDesktopFrameSnapshot('comp-a')).toBeNull();

    saveDesktopFrameSnapshot('comp-a', 'data:image/jpeg;base64,AAA');
    saveDesktopFrameSnapshot('comp-b', 'data:image/jpeg;base64,BBB');

    expect(getDesktopFrameSnapshot('comp-a')).toBe('data:image/jpeg;base64,AAA');
    expect(getDesktopFrameSnapshot('comp-b')).toBe('data:image/jpeg;base64,BBB');

    for (let i = 0; i < 10; i += 1) {
      saveDesktopFrameSnapshot(`comp-${i}`, `data:image/jpeg;base64,${i}`);
    }
    expect(getDesktopFrameSnapshot('comp-a')).toBeNull();
    expect(getDesktopFrameSnapshot('comp-9')).toBe('data:image/jpeg;base64,9');
  });

  test('Layer 2: LRU warm pool keeps the 2-3 most recent online computers and evicts oldest or offline entries', () => {
    expect(DEFAULT_WARM_DESKTOP_POOL_LIMIT).toBeGreaterThanOrEqual(2);
    expect(DEFAULT_WARM_DESKTOP_POOL_LIMIT).toBeLessThanOrEqual(3);

    const online = new Set(['comp-a', 'comp-b', 'comp-c', 'comp-d']);
    let pool = touchWarmDesktopPool([], 'comp-a', online, 3);
    pool = touchWarmDesktopPool(pool, 'comp-b', online, 3);
    pool = touchWarmDesktopPool(pool, 'comp-c', online, 3);
    expect(pool).toEqual(['comp-c', 'comp-b', 'comp-a']);

    pool = touchWarmDesktopPool(pool, 'comp-a', online, 3);
    expect(pool).toEqual(['comp-a', 'comp-c', 'comp-b']);

    pool = touchWarmDesktopPool(pool, 'comp-d', online, 3);
    expect(pool).toEqual(['comp-d', 'comp-a', 'comp-c']);
    expect(pool).not.toContain('comp-b');

    const afterOffline = new Set(['comp-d', 'comp-c']);
    pool = touchWarmDesktopPool(pool, 'comp-d', afterOffline, 3);
    expect(pool).toEqual(['comp-d', 'comp-c']);
  });

  test('MachinesPanel keeps ScreenFrame mounted across machine switches and renders warm-pooled DesktopLiveView sessions', () => {
    const panelSource = readFileSync(
      resolve(import.meta.dirname, '../src/board/machines-panel.tsx'),
      'utf8',
    );
    const liveViewSource = readFileSync(
      resolve(import.meta.dirname, '../src/board/desktop-live-view.tsx'),
      'utf8',
    );

    expect(panelSource).not.toMatch(/<ScreenFrame\s+key=\{key\}/);
    expect(panelSource).toContain('touchWarmDesktopPool');
    expect(liveViewSource).toContain('getDesktopFrameSnapshot');
    expect(liveViewSource).toContain('saveDesktopFrameSnapshot');
    expect(liveViewSource).toContain('qualityLevel');
    expect(liveViewSource).toContain('compressionLevel');
  });
});
