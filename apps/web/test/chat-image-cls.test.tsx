import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { ChatImage, getCachedImageSize, rememberLoadedImageSize } from '../src/detail/chat-image.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { descendants, type ElementNode, installDom, TestEvent } from './mini-dom.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

function mountDomRoot(node: unknown): Root {
  const root = createRoot(node as HTMLElement);
  roots.push(root);
  return root;
}

function byTestId(root: ElementNode, id: string): ElementNode[] {
  return descendants(root).filter((node) => node.getAttribute('data-testid') === id);
}

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

afterEach(async () => {
  await act(async () => {
    while (roots.length > 0) roots.pop()?.unmount();
  });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('ChatImage CLS stability', () => {
  test('locks placeholder frame geometry when async image finishes loading after cold paint', async () => {
    const storage = createMemoryStorage();
    vi.stubGlobal('sessionStorage', storage);
    const { host } = installDom();
    const root = mountDomRoot(host);
    const src = '/api/attachments/att-cls-cold';

    await act(async () => {
      root.render(
        createElement(I18nProvider, {
          initialLocale: 'zh',
          children: createElement(ChatImage, {
            src,
            alt: 'sample-diagram.png',
            name: 'sample-diagram.png',
            onOpen: () => undefined,
            testId: 'chat-artifact-image',
          }),
        }),
      );
    });

    const wrapper = byTestId(host, 'chat-artifact-image')[0];
    expect(wrapper?.getAttribute('data-state')).toBe('loading');

    const img = descendants(host).find((node) => node.tagName === 'IMG') as
      | (ElementNode & { naturalWidth?: number; naturalHeight?: number })
      | undefined;
    expect(img).toBeDefined();
    if (img) {
      img.naturalWidth = 720;
      img.naturalHeight = 420;
    }

    await act(async () => {
      img?.dispatchEvent(new TestEvent('load'));
    });

    expect(wrapper?.getAttribute('data-state')).toBe('ready');
    const imgClass = img?.getAttribute('class') ?? '';
    expect(imgClass).toContain('aspect-[16/10]');
    expect(imgClass).toContain('w-96');
    expect(imgClass).toContain('object-contain');
    expect(img?.style.aspectRatio ?? '').toBe('');
    expect(getCachedImageSize(`${src}?w=960`)).toEqual({ width: 720, height: 420 });
    expect(storage.getItem('cairn:chat-image-sizes:v1')).toContain('att-cls-cold');
  });

  test('hydrates persisted dimensions from sessionStorage on reload so remount reserves exact frame', async () => {
    const storage = createMemoryStorage();
    const src = '/api/attachments/att-cls-reload';
    const imgUrl = `${src}?w=960`;
    storage.setItem(
      'cairn:chat-image-sizes:v1',
      JSON.stringify([[imgUrl, { width: 720, height: 420 }]]),
    );
    vi.stubGlobal('sessionStorage', storage);

    const { host } = installDom();
    const root = mountDomRoot(host);

    await act(async () => {
      root.render(
        createElement(I18nProvider, {
          initialLocale: 'zh',
          children: createElement(ChatImage, {
            src,
            alt: 'sample-diagram.png',
            name: 'sample-diagram.png',
            onOpen: () => undefined,
            testId: 'chat-artifact-image',
          }),
        }),
      );
    });

    const wrapper = byTestId(host, 'chat-artifact-image')[0];
    expect(wrapper?.getAttribute('data-state')).toBe('ready');
    const img = descendants(host).find((node) => node.tagName === 'IMG');
    expect(img?.style.aspectRatio).toBe('720 / 420');
    expect(img?.getAttribute('class') ?? '').not.toContain('aspect-[16/10]');
  });

  test('persists remembered dimensions to sessionStorage', () => {
    const storage = createMemoryStorage();
    vi.stubGlobal('sessionStorage', storage);
    const imgUrl = '/api/attachments/att-cls-persist?w=960';
    rememberLoadedImageSize(imgUrl, 1280, 720);
    const raw = storage.getItem('cairn:chat-image-sizes:v1');
    expect(raw).not.toBeNull();
    expect(JSON.parse(raw ?? '[]')).toContainEqual([imgUrl, { width: 1280, height: 720 }]);
  });
});
