import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { prewarmDesktopIds, prewarmDesktopKey } from '../src/board/machines-panel.js';
import {
  SNAP_BOTTOM_DEADBAND_PX,
  createBottomSnapController,
  createWheelUpYankGuard,
  shouldSnapToBottom,
} from '../src/oar/virtuoso-stream.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

describe('s280 idle scroll stability & animation pause', () => {
  it('scroll-fade uses pure CSS animation-timeline with zero JS hook or style writes', () => {
    expect(existsSync(resolve(__dirname, '../src/hooks/use-scroll-fade.ts'))).toBe(false);
    const motionCss = readFileSync(resolve(__dirname, '../src/styles/motion.css'), 'utf8');
    expect(motionCss).toContain('animation-timeline: scroll(self y)');
    expect(motionCss).toContain('animation-timeline: scroll(self x)');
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

  it('virtuoso snapToBottom breaks 2-state reverse-overscan scrollHeight oscillation loops', () => {
    let actualTop = 2064;
    let assignCount = 0;
    const scroller = {
      clientHeight: 678,
      get scrollHeight() {
        return actualTop <= 2070 ? 2766 : 2742;
      },
      get scrollTop() {
        return actualTop;
      },
      set scrollTop(v: number) {
        assignCount += 1;
        const maxTop = Math.max(0, this.scrollHeight - this.clientHeight);
        actualTop = Math.min(v, maxTop);
      },
    };

    const snapper = createBottomSnapController();
    for (let i = 0; i < 20; i += 1) {
      snapper.snap(scroller);
      if (actualTop > 2070) {
        actualTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      }
    }
    expect(assignCount).toBeLessThanOrEqual(3);

    snapper.reset();
    actualTop = 2000;
    expect(snapper.snap(scroller)).toBe(true);
  });

  it('MachinesPanel prewarmDesktopKey stays stable across array rebuilds', () => {
    const ready = new Set(['m1', 'm2', 'm3', 'm5']);
    const first = [
      { id: 'c1', kind: 'desktop', state: 'running', machine: { id: 'm1', online: true } },
      { id: 'c2', kind: 'desktop', state: 'stopped', machine: { id: 'm2', online: true } },
      { id: 'c3', kind: 'desktop', state: 'running', machine: { id: 'm3', online: false } },
      { id: 'c4', kind: 'browser', state: 'running', machine: { id: 'm1', online: true } },
    ];
    const second = [
      { id: 'c1', kind: 'desktop', state: 'running', machine: { id: 'm1', online: true } },
      { id: 'c2', kind: 'desktop', state: 'stopped', machine: { id: 'm2', online: true } },
    ];
    expect(prewarmDesktopIds(first, ready)).toEqual(['c1']);
    expect(prewarmDesktopKey(first, ready)).toBe(prewarmDesktopKey(second, ready));
    expect(
      prewarmDesktopKey(
        [...first, { id: 'c5', kind: 'desktop', state: 'running', machine: { id: 'm5', online: true } }],
        ready,
      ),
    ).not.toBe(prewarmDesktopKey(first, ready));
  });

  it('app.css pauses infinite animations when page or ancestor is hidden/closed', () => {
    const css = readFileSync(resolve(__dirname, '../src/styles/app.css'), 'utf8');
    expect(css).toContain('html[data-page-hidden="true"]');
    expect(css).toContain('[data-state="closed"]');
    expect(css).toContain('animation-play-state: paused');
  });

  it('wheelUpYankGuard restores unexpected downward yanks within windowMs while tracking upward travel', () => {
    let clock = 1000;
    const guard = createWheelUpYankGuard(250, () => clock);

    expect(guard.filterScrollTop(1200)).toBeNull();

    guard.arm(1000);
    expect(guard.filterScrollTop(850)).toBeNull();
    clock += 20;
    guard.arm(900);
    expect(guard.filterScrollTop(870)).toBeNull();
    expect(guard.filterScrollTop(1150)).toBe(850);
    expect(guard.filterScrollTop(1200)).toBeNull();

    guard.arm(700);
    clock += 300;
    expect(guard.filterScrollTop(1100)).toBeNull();

    guard.arm(600);
    guard.clear();
    expect(guard.filterScrollTop(1100)).toBeNull();
  });
});
