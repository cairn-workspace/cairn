import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, useContext } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, useNavigate } from 'react-router';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { ArtifactHost } from '../src/board/artifact/artifact-host.js';
import { OpenFileContext } from '../src/board/file-pane.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock('../src/api/provider.js', () => ({ useLiveData: () => ({ live: false }) }));

let latestGallery: unknown = null;
let latestOnClose: (() => void) | null = null;
vi.mock('../src/board/artifact/viewers/media-lightbox.js', () => ({
  MediaLightbox: ({ gallery, onClose }: { gallery: unknown; onClose: () => void }) => {
    latestGallery = gallery;
    latestOnClose = onClose;
    return null;
  },
}));

class MiniEl {
  nodeType = 1;
  childNodes: MiniEl[] = [];
  parentNode: MiniEl | null = null;
  ownerDocument: MiniDoc | null = null;
  constructor(readonly tagName: string) {}
  get nodeName() { return this.tagName; }
  appendChild(c: MiniEl) { c.parentNode = this; this.childNodes.push(c); return c; }
  insertBefore(c: MiniEl, b: MiniEl | null) {
    c.parentNode = this;
    const i = b === null ? -1 : this.childNodes.indexOf(b);
    if (i === -1) this.childNodes.push(c); else this.childNodes.splice(i, 0, c);
    return c;
  }
  removeChild(c: MiniEl) { this.childNodes = this.childNodes.filter((x) => x !== c); c.parentNode = null; return c; }
  addEventListener() {}
  removeEventListener() {}
}
class MiniDoc extends MiniEl {
  documentElement = new MiniEl('HTML');
  body = new MiniEl('BODY');
  activeElement: MiniEl | null = this.body;
  defaultView = globalThis;
  constructor() {
    super('#document');
    this.nodeType = 9;
    this.ownerDocument = this;
    this.documentElement.ownerDocument = this;
    this.body.ownerDocument = this;
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.body);
  }
  createElement(t: string) { const e = new MiniEl(t.toUpperCase()); e.ownerDocument = this; return e; }
  createElementNS(_: string, t: string) { return this.createElement(t); }
  createTextNode() { const e = new MiniEl('#text'); e.ownerDocument = this; return e; }
}

let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  latestGallery = null;
  latestOnClose = null;
  vi.unstubAllGlobals();
});

describe('ArtifactHost MediaLightbox route reset', () => {
  test('closes MediaLightbox on browser back and settings navigation without reopening on return', async () => {
    const doc = new MiniDoc();
    const host = doc.createElement('div');
    doc.body.appendChild(host);
    vi.stubGlobal('document', doc);
    vi.stubGlobal('window', { document: doc, addEventListener: () => {}, removeEventListener: () => {} });
    vi.stubGlobal('HTMLElement', MiniEl);
  vi.stubGlobal('HTMLIFrameElement', class HTMLIFrameElement {});
  vi.stubGlobal('SVGElement', class SVGElement {});
    vi.stubGlobal('Element', MiniEl);
    vi.stubGlobal('Node', class Node {});
    vi.stubGlobal('Text', MiniEl);
    let triggerOpen: (() => void) | null = null;
    let triggerGo: ((to: string | number) => void) | null = null;
    function Controls() {
      const openFile = useContext(OpenFileContext);
      const nav = useNavigate();
      triggerOpen = () => openFile?.({ key: '/api/attachments/att_1/raw', name: 'qa-shot.png' });
      triggerGo = (to) => { if (typeof to === 'number') void nav(to); else void nav(to); };
      return null;
    }
    const container: unknown = host;
    if (!(container instanceof Element)) {
      throw new Error('Expected test host to be an Element');
    }
    root = createRoot(container);
    await act(async () => {
      root?.render(createElement(QueryClientProvider, { client: new QueryClient() },
        createElement(MemoryRouter, { initialEntries: ['/app', '/app?project=proj_a&chat=1'] },
          createElement(ArtifactHost, null, createElement(Controls)))));
    });
    await act(async () => triggerOpen?.());
    expect(latestGallery).not.toBeNull();
    await act(async () => triggerGo?.(-1));
    expect(latestGallery).toBeNull();
    await act(async () => triggerGo?.('/app?project=proj_a&chat=1'));
    expect(latestGallery).toBeNull();
    await act(async () => triggerOpen?.());
    expect(latestGallery).not.toBeNull();
    await act(async () => triggerGo?.('/app/settings/account'));
    expect(latestGallery).toBeNull();
    await act(async () => triggerOpen?.());
    expect(latestGallery).not.toBeNull();
    await act(async () => latestOnClose?.());
    expect(latestGallery).toBeNull();
  });
});
