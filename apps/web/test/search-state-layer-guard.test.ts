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

interface FakeLayer {
  z: string;
  parentElement: FakeLayer | null;
  checkVisibility: () => boolean;
}

const layer = (z: string, parentElement: FakeLayer | null = null): FakeLayer => ({
  z,
  parentElement,
  checkVisibility: () => true,
});

async function mountSearch(options: { initialLayers?: FakeLayer[]; bootKey?: { key: string; code: string } } = {}) {
  const dom = installPresenceDom();
  const captureListeners = new Set<(event: KeyboardEvent) => void>();
  const bubbleListeners = new Set<(event: KeyboardEvent) => void>();
  const open = { layers: [...(options.initialLayers ?? [])] as FakeLayer[], search: false };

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
  doc.querySelectorAll = () => (open.search ? [...open.layers, layer('41')] : open.layers);
  vi.stubGlobal('getComputedStyle', (el: Partial<FakeLayer>) => ({
    zIndex: el.z ?? 'auto',
    getPropertyValue: (name: string) => (name === '--z-modal' ? '41' : ''),
  }));
  vi.stubGlobal('navigator', { platform: 'Linux', userAgent: 'CairnDesktop' });

  const { armBootSearchShortcut } = await import('../src/keymap/boot-search.js');
  if (options.bootKey !== undefined) {
    armBootSearchShortcut();
    const bootEvent = createModKeyEvent(options.bootKey.key, options.bootKey.code);
    for (const listener of captureListeners) listener(bootEvent);
    for (const listener of bubbleListeners) listener(bootEvent);
  }
  const { useSearchState } = await import('../src/overlay/search-state.js');

  function Probe() {
    open.search = useSearchState(false, '', true).open;
    return null;
  }

  const root = createRoot(dom.host as HTMLElement);
  roots.push(root);
  await act(async () => {
    root.render(createElement(Probe));
  });

  const press = async (key: string, code: string) => {
    const event = createModKeyEvent(key, code);
    await act(async () => {
      for (const listener of captureListeners) listener(event);
      for (const listener of bubbleListeners) listener(event);
    });
    return event;
  };
  return { open, press };
}

describe('the search palette opens only when no layer is stacked above it', () => {
  it('a dialog or menu above the palette keeps Mod+K and Mod+F with it (#5797)', async () => {
    const { open, press } = await mountSearch();
    open.layers = [layer('50')];

    expect((await press('k', 'KeyK')).defaultPrevented).toBe(false);
    expect((await press('f', 'KeyF')).defaultPrevented).toBe(false);
    expect(open.search).toBe(false);

    open.layers = [layer('auto', layer('55'))];
    expect((await press('k', 'KeyK')).defaultPrevented).toBe(false);
    expect(open.search).toBe(false);
  });

  it('opens over Settings, which sits under the palette, and Mod+K closes it again', async () => {
    const { open, press } = await mountSearch();
    open.layers = [layer('25')];

    expect((await press('k', 'KeyK')).defaultPrevented).toBe(true);
    expect(open.search).toBe(true);

    expect((await press('k', 'KeyK')).defaultPrevented).toBe(true);
    expect(open.search).toBe(false);

    expect((await press('f', 'KeyF')).defaultPrevented).toBe(true);
    expect(open.search).toBe(true);
  });

  it('drops a buffered boot Mod+K shortcut when a higher-z blocking layer is mounted (#5913)', async () => {
    const { open } = await mountSearch({
      initialLayers: [layer('60')],
      bootKey: { key: 'k', code: 'KeyK' },
    });

    expect(open.search).toBe(false);
  });

  it('still opens SearchPanel for a buffered boot Mod+K when only lower layers are mounted (#5913)', async () => {
    const { open } = await mountSearch({
      initialLayers: [layer('25')],
      bootKey: { key: 'k', code: 'KeyK' },
    });

    expect(open.search).toBe(true);
  });
});
