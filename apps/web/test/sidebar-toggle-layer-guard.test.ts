import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KEYMAP } from '../src/keymap/bindings.js';
import { installPresenceDom } from './presence-dom.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const roots: Root[] = [];
afterEach(async () => {
  await act(async () => { while (roots.length > 0) roots.pop()?.unmount(); });
  vi.unstubAllGlobals();
  vi.resetModules();
});

function ctrlBackslash() {
  let dp = false;
  return {
    type: 'keydown', key: '\\', code: 'Backslash',
    metaKey: false, ctrlKey: true, altKey: false, shiftKey: false,
    repeat: false, isComposing: false, keyCode: 0, target: null,
    get defaultPrevented() { return dp; },
    preventDefault() { dp = true; },
  } as unknown as KeyboardEvent;
}

describe('sidebar.toggle layer guard and narrow drawer reset (#5824)', () => {
  it('blocks sidebar.toggle when a modal layer is open and allows it when no layer is open', async () => {
    expect(KEYMAP['sidebar.toggle'].when).toContain('!layer');
    const dom = installPresenceDom();
    const cap = new Set<(e: KeyboardEvent) => void>();
    const bub = new Set<(e: KeyboardEvent) => void>();
    let hasLayer = true;
    let toggled = 0;
    const win = dom.win as Record<string, unknown>;
    win.addEventListener = (t: string, fn: (e: KeyboardEvent) => void, c?: boolean) => { if (t === 'keydown') (c ? cap : bub).add(fn); };
    win.removeEventListener = (t: string, fn: (e: KeyboardEvent) => void, c?: boolean) => { if (t === 'keydown') (c ? cap : bub).delete(fn); };
    const doc = dom.doc as Record<string, unknown>;
    doc.fullscreenElement = null;
    doc.querySelectorAll = () => (hasLayer ? [{ checkVisibility: () => true }] : []);
    vi.stubGlobal('navigator', { platform: 'Linux', userAgent: 'Chrome' });

    const { useKeyCommand } = await import('../src/keymap/keymap.js');
    function Probe() { useKeyCommand('sidebar.toggle', () => { toggled += 1; }); return null; }
    const root = createRoot(dom.host as HTMLElement);
    roots.push(root);
    await act(async () => { root.render(createElement(Probe)); });

    const press = async () => {
      const ev = ctrlBackslash();
      await act(async () => { for (const f of cap) f(ev); for (const f of bub) f(ev); });
      return ev;
    };
    expect((await press()).defaultPrevented).toBe(false);
    expect(toggled).toBe(0);
    hasLayer = false;
    expect((await press()).defaultPrevented).toBe(true);
    expect(toggled).toBe(1);
  });

  it('clears narrow drawer open state when viewport widens so shrinking back does not ghost-reopen', async () => {
    const dom = installPresenceDom();
    const mod = (await import('../src/board/narrow-drawer.js')) as {
      setDrawerOpen: (next: boolean) => void;
      useNarrowDrawerOpen?: (narrow: boolean) => boolean;
    };
    expect(typeof mod.useNarrowDrawerOpen).toBe('function');
    let renderedOpen = false;
    function Probe({ narrow }: { narrow: boolean }) { renderedOpen = mod.useNarrowDrawerOpen!(narrow); return null; }
    const root = createRoot(dom.host as HTMLElement);
    roots.push(root);
    await act(async () => { mod.setDrawerOpen(true); root.render(createElement(Probe, { narrow: true })); });
    expect(renderedOpen).toBe(true);
    await act(async () => { root.render(createElement(Probe, { narrow: false })); });
    expect(renderedOpen).toBe(false);
    await act(async () => { root.render(createElement(Probe, { narrow: true })); });
    expect(renderedOpen).toBe(false);
  });
});
