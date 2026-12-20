import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHostRoot, installDom } from './mini-dom.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const roots: Root[] = [];
afterEach(() => {
  while (roots.length > 0) act(() => roots.pop()?.unmount());
  vi.unstubAllGlobals();
  vi.resetModules();
});

function escEvent() {
  let prevented = false;
  return {
    type: 'keydown',
    key: 'Escape',
    code: 'Escape',
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    repeat: false,
    isComposing: false,
    keyCode: 27,
    which: 27,
    target: null,
    get defaultPrevented() {
      return prevented;
    },
    preventDefault() {
      prevented = true;
    },
  };
}

type FakeKeyEvent = ReturnType<typeof escEvent>;

async function setup() {
  const dom = installDom();
  const cap = new Set<(e: FakeKeyEvent) => void>();
  const bub = new Set<(e: FakeKeyEvent) => void>();
  Object.assign(globalThis.window, {
    addEventListener: (t: string, fn: (e: FakeKeyEvent) => void, c?: boolean) => {
      if (t === 'keydown') (c ? cap : bub).add(fn);
    },
    removeEventListener: (t: string, fn: (e: FakeKeyEvent) => void, c?: boolean) => {
      if (t === 'keydown') (c ? cap : bub).delete(fn);
    },
  });
  Object.assign(globalThis.document, {
    fullscreenElement: null,
    querySelectorAll: () => [],
  });
  vi.stubGlobal('navigator', { platform: 'Linux', userAgent: 'CairnWeb' });
  const { useKeyCommand } = await import('../src/keymap/keymap.js');
  const fire = (onTarget?: (e: FakeKeyEvent) => void) => {
    const e = escEvent();
    act(() => {
      for (const fn of cap) fn(e);
      onTarget?.(e);
      for (const fn of bub) fn(e);
    });
    return e;
  };
  return { dom, useKeyCommand, fire };
}

describe('keymap dispatch across capture and bubble yields (#5816)', () => {
  it('reaches older capture binding when newer bubble yields', async () => {
    const { dom, useKeyCommand, fire } = await setup();
    const order: string[] = [];
    function P() {
      useKeyCommand('artifact.close', () => void order.push('artifact.close'));
      useKeyCommand('selection.dismiss', () => {
        order.push('selection.dismiss');
        return false;
      });
      return null;
    }
    const r = createHostRoot(dom.host);
    roots.push(r);
    act(() => r.render(createElement(P)));
    expect(fire().defaultPrevented).toBe(true);
    expect(order).toEqual(['selection.dismiss', 'artifact.close']);
  });

  it('runs each capture binding at most once across phases and preserves order', async () => {
    const { dom, useKeyCommand, fire } = await setup();
    const order: string[] = [];
    function P() {
      useKeyCommand('task.back', () => void order.push('task.back'));
      useKeyCommand('selection.dismiss', () => {
        order.push('selection.dismiss');
        return false;
      });
      useKeyCommand('artifact.close', () => {
        order.push('artifact.close');
        return false;
      });
      return null;
    }
    const r = createHostRoot(dom.host);
    roots.push(r);
    act(() => r.render(createElement(P)));
    expect(fire().defaultPrevented).toBe(true);
    expect(order).toEqual(['artifact.close', 'selection.dismiss', 'task.back']);
  });

  it('lets newer bubble win before older capture and respects target preventDefault', async () => {
    const { dom, useKeyCommand, fire } = await setup();
    const order: string[] = [];
    function P() {
      useKeyCommand('artifact.close', () => void order.push('artifact.close'));
      useKeyCommand('selection.dismiss', () => void order.push('selection.dismiss'));
      return null;
    }
    const r = createHostRoot(dom.host);
    roots.push(r);
    act(() => r.render(createElement(P)));
    expect(fire((e) => e.preventDefault()).defaultPrevented).toBe(true);
    expect(order).toEqual([]);
    expect(fire().defaultPrevented).toBe(true);
    expect(order).toEqual(['selection.dismiss']);
  });
});
