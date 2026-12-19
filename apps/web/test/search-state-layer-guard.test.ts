import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installPresenceDom } from './presence-dom.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

afterEach(async () => {
  await act(async () => {
    while (roots.length > 0) roots.pop()?.unmount();
  });
  vi.unstubAllGlobals();
  vi.resetModules();
});

function createModKeyEvent(key: string, code: string) {
  let defaultPrevented = false;
  return {
    type: 'keydown',
    key,
    code,
    metaKey: false,
    ctrlKey: true,
    altKey: false,
    shiftKey: false,
    repeat: false,
    isComposing: false,
    keyCode: 0,
    target: null,
    get defaultPrevented() {
      return defaultPrevented;
    },
    preventDefault() {
      defaultPrevented = true;
    },
  } as unknown as KeyboardEvent;
}

describe('useSearchState blocking layer guard', () => {
  it('blocks Mod+K and Mod+F when another modal layer is open, while still allowing Mod+K to close an open search panel', async () => {
    const dom = installPresenceDom();
    const captureListeners = new Set<(event: KeyboardEvent) => void>();
    const bubbleListeners = new Set<(event: KeyboardEvent) => void>();
    let otherDialogVisible = true;
    let currentOpen = false;

    const win = dom.win as Record<string, unknown>;
    win.cairnDesktop = {};
    win.addEventListener = (
      type: string,
      listener: (event: KeyboardEvent) => void,
      capture?: boolean,
    ) => {
      if (type !== 'keydown') return;
      (capture ? captureListeners : bubbleListeners).add(listener);
    };
    win.removeEventListener = (
      type: string,
      listener: (event: KeyboardEvent) => void,
      capture?: boolean,
    ) => {
      if (type !== 'keydown') return;
      (capture ? captureListeners : bubbleListeners).delete(listener);
    };

    const doc = dom.doc as Record<string, unknown>;
    doc.fullscreenElement = null;
    doc.querySelectorAll = () =>
      otherDialogVisible || currentOpen ? [{ checkVisibility: () => true }] : [];

    vi.stubGlobal('navigator', { platform: 'Linux', userAgent: 'CairnDesktop' });

    const { useSearchState } = await import('../src/overlay/search-state.js');

    function Probe() {
      const state = useSearchState(false, '', true);
      currentOpen = state.open;
      return null;
    }

    const fireMod = async (key: string, code: string) => {
      const event = createModKeyEvent(key, code);
      await act(async () => {
        for (const listener of captureListeners) listener(event);
        for (const listener of bubbleListeners) listener(event);
      });
      return event;
    };

    const root = createRoot(dom.host as HTMLElement);
    roots.push(root);

    await act(async () => {
      root.render(createElement(Probe));
    });

    const modKBlocked = await fireMod('k', 'KeyK');
    expect(currentOpen).toBe(false);
    expect(modKBlocked.defaultPrevented).toBe(false);

    const modFBlocked = await fireMod('f', 'KeyF');
    expect(currentOpen).toBe(false);
    expect(modFBlocked.defaultPrevented).toBe(false);

    otherDialogVisible = false;
    const modKOpen = await fireMod('k', 'KeyK');
    expect(currentOpen).toBe(true);
    expect(modKOpen.defaultPrevented).toBe(true);

    const modKClose = await fireMod('k', 'KeyK');
    expect(currentOpen).toBe(false);
    expect(modKClose.defaultPrevented).toBe(true);
  });
});
