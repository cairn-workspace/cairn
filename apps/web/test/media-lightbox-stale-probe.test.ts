import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceFileNotice } from '../src/api/workspace-file.js';
import { installPresenceDom } from './presence-dom.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const probesByUrl = new Map<string, Deferred<WorkspaceFileNotice>>();

vi.mock('../src/api/workspace-file.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api/workspace-file.js')>();
  return {
    ...actual,
    mediaFileProblem: vi.fn((url: string) => {
      const next = deferred<WorkspaceFileNotice>();
      probesByUrl.set(url, next);
      return next.promise;
    }),
  };
});

vi.mock('../src/board/file-data.js', () => ({
  useAttachmentFiles: (key: string) => ({
    src: `/api/attachments/${key}`,
    downloadHref: `/api/attachments/${key}?download=1`,
  }),
}));

vi.mock('@base-ui/react/dialog', () => {
  const pass =
    (tag: string) =>
    ({ children, initialFocus: _initialFocus, ...rest }: { children?: ReactNode; initialFocus?: unknown; [key: string]: unknown }) =>
      createElement(tag, rest, children);
  return {
    Dialog: {
      Root: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
        open ? createElement('div', { 'data-mock-root': 'true' }, children) : null,
      Portal: ({ children }: { children?: ReactNode }) => children ?? null,
      Backdrop: pass('div'),
      Popup: pass('div'),
      Title: pass('h2'),
      Close: pass('button'),
    },
  };
});

vi.mock('../src/components/ui/button.js', () => ({
  Button: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) =>
    createElement('button', rest, children),
}));

vi.mock('../src/components/icon-tooltip.js', () => ({
  IconTooltip: ({ children, trigger }: { children?: ReactNode; trigger: ReactNode }) =>
    createElement('span', null, trigger, children),
}));

vi.mock('../src/board/artifact/viewers/zoom.js', () => ({
  MIN_ZOOM: 0.1,
  MAX_ZOOM: 4,
  usePinchZoom: () => {},
  ZoomControl: () => createElement('div', { 'data-testid': 'artifact-zoom' }),
}));

vi.mock('../src/keymap/keymap.js', () => ({
  useKeyCommand: () => {},
}));

import { MediaLightbox } from '../src/board/artifact/viewers/media-lightbox.js';
import { ChatImage } from '../src/detail/chat-image.js';
import { I18nProvider } from '../src/i18n/provider.js';

interface MiniNode {
  tagName: string;
  attributes: Map<string, string>;
  childNodes: MiniNode[];
  [key: string]: unknown;
}

function findAll(node: MiniNode, pred: (el: MiniNode) => boolean, out: MiniNode[] = []): MiniNode[] {
  if (pred(node)) out.push(node);
  for (const child of node.childNodes ?? []) findAll(child, pred, out);
  return out;
}

function reactProps(node: MiniNode): Record<string, unknown> {
  const key = Object.keys(node).find((k) => k.startsWith('__reactProps$'));
  return key !== undefined ? (node[key] as Record<string, unknown>) : {};
}

const roots: Root[] = [];

afterEach(async () => {
  await act(async () => {
    while (roots.length > 0) roots.pop()?.unmount();
  });
  probesByUrl.clear();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('stale mediaFileProblem probes do not overwrite switched media', () => {
  it('MediaLightbox discards delayed probe error from previous item after switching to next item', async () => {
    const dom = installPresenceDom();
    vi.stubGlobal('HTMLButtonElement', class HTMLButtonElement {});
    dom.win.setTimeout = globalThis.setTimeout;
    dom.win.clearTimeout = globalThis.clearTimeout;
    const items = [
      { key: 'att-broken', name: 'slide-1-broken.png' },
      { key: 'att-healthy', name: 'slide-2-healthy.png' },
    ];
    const queryClient = new QueryClient();
    const renderGallery = (index: number) =>
      createElement(QueryClientProvider, {
        client: queryClient,
        children: createElement(I18nProvider, {
          initialLocale: 'zh',
          children: createElement(MediaLightbox, {
            gallery: { items, index },
            onSelect: () => {},
            onClose: () => {},
          }),
        }),
      });

    const root = createRoot(dom.host as HTMLElement);
    roots.push(root);

    await act(async () => {
      root.render(renderGallery(0));
    });
    const brokenImg = findAll(
      dom.host as MiniNode,
      (el) => el.attributes.get('data-testid') === 'media-lightbox-image',
    )[0];
    expect(brokenImg).toBeDefined();

    await act(async () => {
      (reactProps(brokenImg!).onError as (() => void) | undefined)?.();
    });
    const brokenProbe = probesByUrl.get('/api/attachments/att-broken');
    expect(brokenProbe).toBeDefined();

    await act(async () => {
      root.render(renderGallery(1));
    });
    const healthyImg = findAll(
      dom.host as MiniNode,
      (el) => el.attributes.get('data-testid') === 'media-lightbox-image',
    )[0];
    expect(healthyImg).toBeDefined();

    await act(async () => {
      brokenProbe!.resolve('gone');
      await Promise.resolve();
    });

    const stillHealthy = findAll(
      dom.host as MiniNode,
      (el) => el.attributes.get('data-testid') === 'media-lightbox-image',
    );
    const zoomToolbar = findAll(
      dom.host as MiniNode,
      (el) => el.attributes.get('data-testid') === 'artifact-zoom',
    );
    const errorNotice = findAll(
      dom.host as MiniNode,
      (el) => el.attributes.get('data-testid') === 'media-lightbox-problem',
    );
    expect(stillHealthy).toHaveLength(1);
    expect(zoomToolbar).toHaveLength(1);
    expect(errorNotice).toHaveLength(0);
  });

  it('ChatImage discards delayed probe error from previous src after src changes', async () => {
    const dom = installPresenceDom();
    const renderImage = (src: string, name: string) =>
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(ChatImage, {
          src,
          alt: name,
          name,
          onOpen: undefined,
          testId: 'chat-image-under-test',
        }),
      });

    const root = createRoot(dom.host as HTMLElement);
    roots.push(root);

    await act(async () => {
      root.render(renderImage('/api/attachments/old-broken', 'old.png'));
    });
    const oldImg = findAll(dom.host as MiniNode, (el) => el.tagName === 'IMG')[0];
    expect(oldImg).toBeDefined();

    await act(async () => {
      (reactProps(oldImg!).onError as (() => void) | undefined)?.();
    });
    const oldProbe = probesByUrl.get('/api/attachments/old-broken');
    expect(oldProbe).toBeDefined();

    await act(async () => {
      root.render(renderImage('/api/attachments/new-offline', 'new.png'));
    });
    const newImg = findAll(dom.host as MiniNode, (el) => el.tagName === 'IMG')[0];
    expect(newImg).toBeDefined();

    await act(async () => {
      (reactProps(newImg!).onError as (() => void) | undefined)?.();
    });

    await act(async () => {
      oldProbe!.resolve('gone');
      await Promise.resolve();
    });

    const textContent = (node: MiniNode): string =>
      node.tagName === '#text'
        ? String(node.nodeValue ?? '')
        : (node.childNodes ?? []).map(textContent).join('');
    expect(textContent(dom.host as MiniNode)).not.toContain('工作区');
  });
});
