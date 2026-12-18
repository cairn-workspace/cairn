import { readFileSync } from 'node:fs';
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { setDrawerOpen, useDrawerOpen } from '../src/board/narrow-drawer.js';
import { runKeyCommand } from '../src/keymap/keymap.js';
import { useSearchState } from '../src/overlay/search-state.js';
import { installDom } from './mini-dom.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  setDrawerOpen(false);
});

describe('search palette closes narrow sidebar drawer and stacks on the dialog layer (#5576)', () => {
  it('closes the narrow sidebar drawer when Ctrl+K toggles search open', () => {
    const { host } = installDom();
    let searchOpen = false;
    let drawerOpen = false;

    function Probe() {
      const search = useSearchState(false, '', true);
      searchOpen = search.open;
      drawerOpen = useDrawerOpen();
      return null;
    }

    const root = createRoot(host as unknown as HTMLElement);
    act(() => root.render(h(Probe)));

    act(() => setDrawerOpen(true));
    expect(drawerOpen).toBe(true);
    expect(searchOpen).toBe(false);

    act(() => {
      runKeyCommand('search.toggle');
    });
    expect(searchOpen).toBe(true);
    expect(drawerOpen).toBe(false);

    act(() => {
      runKeyCommand('search.toggle');
    });
    expect(searchOpen).toBe(false);
    expect(drawerOpen).toBe(false);

    act(() => root.unmount());
  });

  it('closes the narrow sidebar drawer when search.open or setOpen(true) opens search', () => {
    const { host } = installDom();
    let searchOpen = false;
    let drawerOpen = false;
    let setOpen: (next: boolean) => void = () => {};

    function Probe() {
      const search = useSearchState(false, '', true);
      searchOpen = search.open;
      setOpen = search.setOpen;
      drawerOpen = useDrawerOpen();
      return null;
    }

    const root = createRoot(host as unknown as HTMLElement);
    act(() => root.render(h(Probe)));

    act(() => setDrawerOpen(true));
    expect(drawerOpen).toBe(true);

    act(() => {
      runKeyCommand('search.open');
    });
    expect(searchOpen).toBe(true);
    expect(drawerOpen).toBe(false);

    act(() => setOpen(false));
    act(() => setDrawerOpen(true));
    expect(drawerOpen).toBe(true);

    act(() => setOpen(true));
    expect(searchOpen).toBe(true);
    expect(drawerOpen).toBe(false);

    act(() => root.unmount());
  });

  it('renders SearchPanel using SEARCH_PANEL_Z so it aligns with the blocking-layer stack guard', () => {
    const src = readFileSync(new URL('../src/overlay/search-panel.tsx', import.meta.url), 'utf8');
    expect(src).toContain('zIndex={`var(${SEARCH_PANEL_Z})`}');
  });
});
