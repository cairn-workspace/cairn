import { createElement as h } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DockedPanelSlideSlot } from '../src/board/home-c.js';
import { descendants, type ElementNode, installDom } from './mini-dom.js';

let root: Root | null = null;
const origRaf = globalThis.requestAnimationFrame;
const origCancelRaf = globalThis.cancelAnimationFrame;

afterEach(() => {
  if (root) {
    flushSync(() => {
      root?.unmount();
    });
    root = null;
  }
  globalThis.requestAnimationFrame = origRaf;
  globalThis.cancelAnimationFrame = origCancelRaf;
  vi.useRealTimers();
});

function installManualRaf() {
  let nextId = 1;
  const queue = new Map<number, FrameRequestCallback>();
  globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => {
    const id = nextId++;
    queue.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = (id: number) => {
    queue.delete(id);
  };
  return {
    flushFrame() {
      const entries = [...queue.entries()];
      queue.clear();
      for (const [, cb] of entries) cb(performance.now());
    },
  };
}

function findSlot(container: ElementNode): ElementNode | undefined {
  return descendants(container).find(
    (node) => node.getAttribute('data-slot') === 'docked-panel-slot',
  );
}

describe('DockedPanelSlideSlot reflow-free toggling (#5831)', () => {
  it('opens and rapidly re-opens mid-close without forcing synchronous offsetWidth reflow or snapping to 0px', () => {
    vi.useFakeTimers();
    const raf = installManualRaf();
    const { host } = installDom();
    Object.assign(globalThis.window, {
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
    });

    let offsetWidthReads = 0;
    const proto = Object.getPrototypeOf(host);
    if (!Object.getOwnPropertyDescriptor(proto, 'dataset')) {
      Object.defineProperty(proto, 'dataset', {
        configurable: true,
        get() {
          return {};
        },
      });
    }
    Object.defineProperty(proto, 'offsetWidth', {
      configurable: true,
      get() {
        offsetWidthReads += 1;
        return 0;
      },
    });

    root = createRoot(host as never);

    const renderSlot = (open: boolean, targetWidth = 420) => {
      flushSync(() => {
        root?.render(
          h(
            DockedPanelSlideSlot,
            {
              open,
              wide: true,
              maximized: false,
              fullWidth: false,
              targetWidth,
              switchKey: 'team-1',
              children: h('div', null, 'drawer body'),
            },
          ),
        );
      });
    };

    renderSlot(false);
    renderSlot(true);

    const slot = findSlot(host);
    expect(slot).toBeDefined();
    expect(offsetWidthReads).toBe(0);

    const widthWrites: string[] = [];
    const styleTarget = slot?.style as Record<string, string>;
    let currentWidth = styleTarget.width ?? '';
    Object.defineProperty(styleTarget, 'width', {
      configurable: true,
      get() {
        return currentWidth;
      },
      set(v: string) {
        widthWrites.push(v);
        currentWidth = v;
      },
    });

    raf.flushFrame();
    raf.flushFrame();
    expect(currentWidth).toBe('420px');
    expect(offsetWidthReads).toBe(0);

    renderSlot(false);
    raf.flushFrame();
    expect(currentWidth).toBe('0px');

    currentWidth = '210px';
    widthWrites.length = 0;
    offsetWidthReads = 0;

    renderSlot(true);
    expect(offsetWidthReads).toBe(0);
    expect(widthWrites).not.toContain('0px');

    raf.flushFrame();
    raf.flushFrame();
    expect(currentWidth).toBe('420px');
    expect(offsetWidthReads).toBe(0);
  });
});
