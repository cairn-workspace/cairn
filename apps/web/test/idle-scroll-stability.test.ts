import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { prewarmDesktopIds, prewarmDesktopKey } from '../src/board/machines-panel.js';
import { createScrollFadeSync } from '../src/hooks/use-scroll-fade.js';
import {
  SNAP_BOTTOM_DEADBAND_PX,
  createBottomSnapController,
  shouldSnapToBottom,
} from '../src/oar/virtuoso-stream.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

describe('s280 idle scroll stability & animation pause', () => {
  it('useScrollFade caches computed fade size and skips no-op style writes at rest', () => {
    const writes: Array<[string, string]> = [];
    const el = {
      scrollTop: 500,
      scrollHeight: 1000,
      clientHeight: 500,
      scrollLeft: 0,
      scrollWidth: 400,
      clientWidth: 400,
      style: {
        setProperty(name: string, value: string) {
          writes.push([name, value]);
        },
      },
    };
    const getComputed = vi.fn(() => ({
      getPropertyValue(prop: string) {
        return prop === '--scroll-fade-size' ? '28' : '';
      },
    }));

    const controller = createScrollFadeSync(el, {
      orientation: 'vertical',
      getComputedStyleFn: getComputed,
    });

    controller.sync();
    expect(writes).toEqual([
      ['--scroll-fade-top', '28px'],
      ['--scroll-fade-bottom', '0px'],
    ]);
    expect(getComputed).toHaveBeenCalledTimes(1);

    writes.length = 0;
    for (let i = 0; i < 50; i += 1) {
      controller.sync();
    }
    expect(writes).toEqual([]);
    expect(getComputed).toHaveBeenCalledTimes(1);

    el.scrollTop = 200;
    controller.sync();
    expect(writes).toEqual([['--scroll-fade-bottom', '28px']]);
  });

  it('virtuoso snapToBottom uses >= 1.5px deadband and breaks WebKit clamped-scroll loops', () => {
    expect(SNAP_BOTTOM_DEADBAND_PX).toBeGreaterThanOrEqual(1.5);
    expect(shouldSnapToBottom(999.9, 1000)).toBe(false);
    expect(shouldSnapToBottom(999.5, 1000)).toBe(false);
    expect(shouldSnapToBottom(998.5, 1000)).toBe(false);
    expect(shouldSnapToBottom(995, 1000)).toBe(true);

    let actualTop = 997.5;
    let assignCount = 0;
    const scroller = {
      scrollHeight: 1500,
      clientHeight: 500,
      get scrollTop() {
        return actualTop;
      },
      set scrollTop(_v: number) {
        assignCount += 1;
        actualTop = 997.5;
      },
    };

    const snapper = createBottomSnapController();
    snapper.snap(scroller);
    expect(assignCount).toBe(1);

    for (let i = 0; i < 20; i += 1) {
      snapper.snap(scroller);
    }
    expect(assignCount).toBe(1);

    scroller.scrollHeight = 1700;
    snapper.snap(scroller);
    expect(assignCount).toBe(2);
  });

  it('MachinesPanel prewarmDesktopKey stays stable across array rebuilds', () => {
    const first = [
      { id: 'c1', kind: 'desktop', state: 'running', machine: { online: true } },
      { id: 'c2', kind: 'desktop', state: 'stopped', machine: { online: true } },
      { id: 'c3', kind: 'desktop', state: 'running', machine: { online: false } },
      { id: 'c4', kind: 'browser', state: 'running', machine: { online: true } },
    ];
    const second = [
      { id: 'c1', kind: 'desktop', state: 'running', machine: { online: true } },
      { id: 'c2', kind: 'desktop', state: 'stopped', machine: { online: true } },
    ];
    expect(prewarmDesktopIds(first)).toEqual(['c1']);
    expect(prewarmDesktopKey(first)).toBe(prewarmDesktopKey(second));
    expect(
      prewarmDesktopKey([
        ...first,
        { id: 'c5', kind: 'desktop', state: 'running', machine: { online: true } },
      ]),
    ).not.toBe(prewarmDesktopKey(first));
  });

  it('app.css pauses infinite animations when page or ancestor is hidden/closed', () => {
    const css = readFileSync(resolve(__dirname, '../src/styles/app.css'), 'utf8');
    expect(css).toContain('html[data-page-hidden="true"]');
    expect(css).toContain('[data-state="closed"]');
    expect(css).toContain('animation-play-state: paused');
  });
});
