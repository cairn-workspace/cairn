import { QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { LiveDataContext } from '../src/api/provider.js';
import { remoteRoutesQuery } from '../src/api/settings-queries.js';
import {
  type SegmentedOption,
  SegmentedRadio,
  segmentedOptionsSignature,
} from '../src/components/segmented.js';
import {
  type RoutingSourceGroup,
  type RoutingTarget,
  type RoutingWire,
  routingGraphSignature,
  sameWires,
} from '../src/components/settings/routing-graph.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import type {
  DesktopHostBridge,
  DesktopHostStatus,
  DesktopMacosUnlockBridge,
  DesktopMacosUnlockStatus,
} from '../src/desktop-shell.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { prefetchSettingsSection } from '../src/lib/route-prefetch.js';
import { EmbeddedShell, useEmbeddedShellActive } from '../src/pages/shell.js';
import {
  invalidateCachedHostStatus,
  loadCachedHostStatus,
  loadCachedMacosUnlockStatus,
  useCachedHostStatus,
  useCachedMacosUnlockStatus,
  writeCachedHostStatus,
  writeCachedMacosUnlockStatus,
} from '../src/resources/desktop-host-cache.js';
import { QuotaSection } from '../src/resources/subscription-quota.js';
import { RemoteAccessPage } from '../src/routes/remote-access-page.js';
import {
  defaultSettingsHref,
  SETTINGS_SECTION_STORAGE_KEY,
} from '../src/settings/settings-href.js';
import { installPresenceDom } from './presence-dom.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key) => map.get(key) ?? null,
    key: (index) => [...map.keys()][index] ?? null,
    removeItem: (key) => {
      map.delete(key);
    },
    setItem: (key, value) => {
      map.set(key, value);
    },
  };
}

function makeHostStatus(activeId: string): DesktopHostStatus {
  return {
    activeId,
    connections: [
      { id: 'local', kind: 'local', name: 'This computer', url: null },
      { id: 'remote-1', kind: 'remote', name: 'Studio', url: 'https://studio.example.test' },
    ],
    residentSupported: true,
    residentInstalled: false,
    attachedToResident: false,
  };
}

function makeHostBridge(
  statusImpl: () => Promise<DesktopHostStatus | null>,
): DesktopHostBridge & { statusSpy: ReturnType<typeof vi.fn<() => Promise<DesktopHostStatus | null>>> } {
  const statusSpy = vi.fn(statusImpl);
  return {
    statusSpy,
    status: statusSpy,
    addRemote: vi.fn(async () => null),
    removeRemote: vi.fn(async () => null),
    pairRemote: vi.fn(async () => 'token'),
    setResident: vi.fn(async () => null),
  };
}

function makeUnlockBridge(
  statusImpl: () => Promise<DesktopMacosUnlockStatus | null>,
): DesktopMacosUnlockBridge & {
  statusSpy: ReturnType<typeof vi.fn<() => Promise<DesktopMacosUnlockStatus | null>>>;
} {
  const statusSpy = vi.fn(statusImpl);
  return {
    statusSpy,
    status: statusSpy,
    save: vi.fn(async () => ({
      supported: true,
      enabled: true,
      username: 'owner',
      defaultUsername: 'owner',
    })),
    clear: vi.fn(async () => ({
      supported: true,
      enabled: false,
      username: null,
      defaultUsername: 'owner',
    })),
  };
}

interface LayoutEvent {
  type: string;
  target: LayoutEl;
  currentTarget: LayoutEl;
  bubbles: boolean;
  cancelable: boolean;
  button: number;
  buttons: number;
  detail: number;
  timeStamp: number;
  defaultPrevented: boolean;
  preventDefault: () => void;
  stopPropagation: () => void;
}

class LayoutTextNode {
  nodeType = 3;
  parentNode: LayoutEl | null = null;
  ownerDocument: LayoutDoc | null = null;
  childNodes: never[] = [];
  constructor(public data: string) {}
  get nodeValue() {
    return this.data;
  }
  get textContent() {
    return this.data;
  }
  set textContent(value: string) {
    this.data = value;
  }
}

class LayoutEl {
  nodeType = 1;
  childNodes: Array<LayoutEl | LayoutTextNode> = [];
  attributes = new Map<string, string>();
  listeners = new Map<string, Array<(event: LayoutEvent) => void>>();
  style: Record<string, string> = {};
  parentNode: LayoutEl | null = null;
  ownerDocument: LayoutDoc | null = null;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  disabled = false;
  inert = false;
  outerHTML = '';
  private metrics: {
    onReadOffsetWidth?: () => void;
    onReadOffsetTop?: () => void;
  };
  constructor(
    readonly tagName: string,
    metrics: { onReadOffsetWidth?: () => void; onReadOffsetTop?: () => void } = {},
  ) {
    this.metrics = metrics;
  }
  get nodeName() {
    return this.tagName;
  }
  setAttribute(key: string, value: string) {
    this.attributes.set(key, String(value));
  }
  getAttribute(key: string) {
    return this.attributes.get(key) ?? null;
  }
  removeAttribute(key: string) {
    this.attributes.delete(key);
  }
  hasAttribute(key: string) {
    return this.attributes.has(key);
  }
  get className() {
    return this.getAttribute('class') ?? '';
  }
  set className(value: string) {
    this.setAttribute('class', value);
  }
  get textContent(): string {
    return this.childNodes.map((child) => child.textContent).join('');
  }
  set textContent(value: string) {
    this.childNodes = [];
    if (value && this.ownerDocument !== null) {
      this.appendChild(this.ownerDocument.createTextNode(value));
    }
  }
  get firstChild(): LayoutEl | LayoutTextNode | null {
    return this.childNodes[0] ?? null;
  }
  get nextSibling(): LayoutEl | LayoutTextNode | null {
    const siblings = this.parentNode?.childNodes;
    if (siblings === undefined) return null;
    return siblings[siblings.indexOf(this) + 1] ?? null;
  }
  get offsetLeft(): number {
    if (this.tagName !== 'BUTTON' || this.parentNode === null) return 0;
    const buttons = this.parentNode.childNodes.filter(
      (node): node is LayoutEl => node instanceof LayoutEl && node.tagName === 'BUTTON',
    );
    const idx = Math.max(0, buttons.indexOf(this));
    return 2 + idx * 82;
  }
  get offsetTop(): number {
    this.metrics.onReadOffsetTop?.();
    return 2;
  }
  get offsetWidth(): number {
    this.metrics.onReadOffsetWidth?.();
    return this.tagName === 'BUTTON' ? 80 : 250;
  }
  get offsetHeight(): number {
    return this.tagName === 'BUTTON' ? 28 : 32;
  }
  focus() {}
  appendChild<T extends LayoutEl | LayoutTextNode>(node: T): T {
    return this.insertBefore(node, null);
  }
  insertBefore<T extends LayoutEl | LayoutTextNode>(
    node: T,
    ref: LayoutEl | LayoutTextNode | null,
  ): T {
    node.parentNode?.removeChild(node);
    node.parentNode = this;
    const index = ref === null ? -1 : this.childNodes.indexOf(ref);
    if (index === -1) this.childNodes.push(node);
    else this.childNodes.splice(index, 0, node);
    return node;
  }
  removeChild<T extends LayoutEl | LayoutTextNode>(node: T): T {
    const index = this.childNodes.indexOf(node);
    if (index >= 0) this.childNodes.splice(index, 1);
    node.parentNode = null;
    return node;
  }
  addEventListener(type: string, fn: (event: LayoutEvent) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, fn: (event: LayoutEvent) => void) {
    this.listeners.set(
      type,
      (this.listeners.get(type) ?? []).filter((item) => item !== fn),
    );
  }
  dispatch(type: string, target: LayoutEl = this) {
    const event: LayoutEvent = {
      type,
      target,
      currentTarget: this,
      bubbles: true,
      cancelable: true,
      button: 0,
      buttons: 0,
      detail: 1,
      timeStamp: 0,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {},
    };
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event);
  }
}

class LayoutDoc extends LayoutEl {
  documentElement: LayoutEl;
  body: LayoutEl;
  defaultView: Record<string, unknown> | null = null;
  activeElement: LayoutEl | null = null;
  visibilityState = 'visible';
  constructor(private readonly elMetrics: { onReadOffsetWidth?: () => void; onReadOffsetTop?: () => void }) {
    super('#document');
    this.nodeType = 9;
    this.documentElement = this.createElement('html');
    this.body = this.createElement('body');
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.body);
  }
  hasFocus() {
    return true;
  }
  createElement(tag: string) {
    const el = new LayoutEl(tag.toUpperCase(), this.elMetrics);
    el.ownerDocument = this;
    return el;
  }
  createElementNS(_ns: string, tag: string) {
    return this.createElement(tag);
  }
  createTextNode(text: string) {
    const node = new LayoutTextNode(text);
    node.ownerDocument = this;
    return node;
  }
}

function installLayoutDom(): {
  host: LayoutEl;
  reads: { offsetWidth: number; offsetTop: number };
  triggerResize: () => void;
} {
  const reads = { offsetWidth: 0, offsetTop: 0 };
  const doc = new LayoutDoc({
    onReadOffsetWidth: () => {
      reads.offsetWidth += 1;
    },
    onReadOffsetTop: () => {
      reads.offsetTop += 1;
    },
  });
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  const storage = createMemoryStorage();
  const resizeCallbacks = new Set<ResizeObserverCallback>();
  class FakeResizeObserver {
    constructor(private readonly cb: ResizeObserverCallback) {}
    observe() {
      resizeCallbacks.add(this.cb);
    }
    unobserve() {}
    disconnect() {
      resizeCallbacks.delete(this.cb);
    }
  }
  const winListeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const NodeCtor = class Node {};
  const HTMLIFrameElementCtor = class HTMLIFrameElement {};
  const SVGElementCtor = class SVGElement {};
  const win: Record<string, unknown> = {
    document: doc,
    location: {
      pathname: '/app/settings/remote',
      search: '',
      hash: '',
      origin: 'http://localhost',
      href: 'http://localhost/app/settings/remote',
      assign: () => {},
      replace: () => {},
      reload: () => {},
    },
    localStorage: storage,
    HTMLElement: LayoutEl,
    Element: LayoutEl,
    Node: NodeCtor,
    Text: LayoutTextNode,
    HTMLIFrameElement: HTMLIFrameElementCtor,
    SVGElement: SVGElementCtor,
    ResizeObserver: FakeResizeObserver,
    setTimeout: (...args: Parameters<typeof setTimeout>) => globalThis.setTimeout(...args),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => globalThis.clearTimeout(id),
    requestAnimationFrame: (cb: FrameRequestCallback) => globalThis.setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => globalThis.clearTimeout(id),
    matchMedia: () => ({
      matches: false,
      media: '',
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
    addEventListener: (type: string, fn: (...args: unknown[]) => void) => {
      const set = winListeners.get(type) ?? new Set();
      set.add(fn);
      winListeners.set(type, set);
    },
    removeEventListener: (type: string, fn: (...args: unknown[]) => void) => {
      winListeners.get(type)?.delete(fn);
    },
    dispatchEvent: (event: { type: string }) => {
      for (const fn of [...(winListeners.get(event.type) ?? [])]) fn(event);
      return true;
    },
  };
  doc.defaultView = win;
  vi.stubGlobal('document', doc);
  vi.stubGlobal('window', win);
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('HTMLElement', LayoutEl);
  vi.stubGlobal('Element', LayoutEl);
  vi.stubGlobal('Node', NodeCtor);
  vi.stubGlobal('Text', LayoutTextNode);
  vi.stubGlobal('HTMLIFrameElement', HTMLIFrameElementCtor);
  vi.stubGlobal('SVGElement', SVGElementCtor);
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  vi.stubGlobal('navigator', { language: 'zh-CN', userAgent: '' });
  vi.stubGlobal('event', null);
  return {
    host,
    reads,
    triggerResize: () => {
      for (const cb of [...resizeCallbacks]) {
        cb([], new FakeResizeObserver(cb) as ResizeObserver);
      }
    },
  };
}

function walkLayoutEls(node: LayoutEl | LayoutTextNode, acc: LayoutEl[] = []): LayoutEl[] {
  if (node instanceof LayoutEl) {
    acc.push(node);
    for (const child of node.childNodes) walkLayoutEls(child, acc);
  }
  return acc;
}

function findLayoutTestId(root: LayoutEl, testId: string): LayoutEl | undefined {
  return walkLayoutEls(root).find((node) => node.getAttribute('data-testid') === testId);
}

function mountLayoutRoot(host: unknown): Root {
  const root = createRoot(host as HTMLElement);
  roots.push(root);
  return root;
}

function clickLayoutEl(root: LayoutEl, target: LayoutEl): void {
  const delegate = walkLayoutEls(root).find((node) => node.listeners.has('click')) ?? root;
  act(() => {
    delegate.dispatch('click', target);
  });
}

afterEach(async () => {
  await act(async () => {
    while (roots.length > 0) roots.pop()?.unmount();
  });
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('M4b F19: direct settings href and EmbeddedShell active context', () => {
  test('defaultSettingsHref reads stored section and falls back to /app/settings/account', () => {
    const storage = createMemoryStorage();
    vi.stubGlobal('window', { localStorage: storage });

    expect(defaultSettingsHref()).toBe('/app/settings/account');

    storage.setItem(SETTINGS_SECTION_STORAGE_KEY, 'routing');
    expect(defaultSettingsHref()).toBe('/app/settings/routing');

    storage.setItem(SETTINGS_SECTION_STORAGE_KEY, 'remote');
    expect(defaultSettingsHref()).toBe('/app/settings/remote');

    storage.setItem(SETTINGS_SECTION_STORAGE_KEY, 'unknown-section');
    expect(defaultSettingsHref()).toBe('/app/settings/account');
  });

  test('useEmbeddedShellActive defaults to true standalone and reflects active flag from EmbeddedShell', () => {
    function Probe() {
      const active = useEmbeddedShellActive();
      return createElement('span', { 'data-active': String(active) }, String(active));
    }

    const standaloneHtml = renderToStaticMarkup(createElement(Probe));
    expect(standaloneHtml).toContain('data-active="true"');

    const hiddenHtml = renderToStaticMarkup(
      createElement(
        EmbeddedShell.Provider,
        { value: { titleMetaSlot: null, active: false } },
        createElement(Probe),
      ),
    );
    expect(hiddenHtml).toContain('data-active="false"');

    const activeHtml = renderToStaticMarkup(
      createElement(
        EmbeddedShell.Provider,
        { value: { titleMetaSlot: null, active: true } },
        createElement(Probe),
      ),
    );
    expect(activeHtml).toContain('data-active="true"');
  });
});

describe('M4b F19: segmentedOptionsSignature, routingGraphSignature, and sameWires', () => {
  test('segmentedOptionsSignature stays equal across cloned arrays and changes on label, disabled, or value edits', () => {
    const base = segmentedOptionsSignature([
      { value: 'providers', label: '服务商 (3)' },
      { value: 'routing', label: '路由与常用', disabled: false },
    ]);
    const cloned = segmentedOptionsSignature([
      { value: 'providers', label: '服务商 (3)' },
      { value: 'routing', label: '路由与常用', disabled: false },
    ]);
    expect(cloned).toBe(base);

    const changedLabel = segmentedOptionsSignature([
      { value: 'providers', label: '服务商 (4)' },
      { value: 'routing', label: '路由与常用', disabled: false },
    ]);
    expect(changedLabel).not.toBe(base);

    const changedDisabled = segmentedOptionsSignature([
      { value: 'providers', label: '服务商 (3)' },
      { value: 'routing', label: '路由与常用', disabled: true },
    ]);
    expect(changedDisabled).not.toBe(base);

    const changedValue = segmentedOptionsSignature([
      { value: 'accounts', label: '服务商 (3)' },
      { value: 'routing', label: '路由与常用', disabled: false },
    ]);
    expect(changedValue).not.toBe(base);
  });

  test('routingGraphSignature stays stable for cloned inputs and reacts to topology or state changes', () => {
    const makeGroups = (broken = false): RoutingSourceGroup[] => [
      {
        label: 'Coordinator 与任务',
        nodes: [
          {
            id: 'coordinator',
            name: 'Coordinator',
            tag: 'Claude Sonnet 4.6',
            target: 'provider:p1',
            broken,
          },
        ],
      },
    ];
    const makeTargets = (unavailable = false): RoutingTarget[] => [
      { id: 'provider:p1', name: 'Anthropic', unavailable },
    ];

    expect(routingGraphSignature([], [])).toBe('');

    const sig1 = routingGraphSignature(makeGroups(false), makeTargets(false));
    const sig2 = routingGraphSignature(makeGroups(false), makeTargets(false));
    expect(sig2).toBe(sig1);

    expect(routingGraphSignature(makeGroups(true), makeTargets(false))).not.toBe(sig1);
    expect(routingGraphSignature(makeGroups(false), makeTargets(true))).not.toBe(sig1);
  });

  test('sameWires detects identical wire arrays and rejects geometry, length, or broken changes', () => {
    const prev: RoutingWire[] = [
      { from: 'g/a', to: 'provider:p1', d: 'M10 10 C20 10 20 30 30 30', broken: false },
    ];
    const identical: RoutingWire[] = [
      { from: 'g/a', to: 'provider:p1', d: 'M10 10 C20 10 20 30 30 30', broken: false },
    ];
    const moved: RoutingWire[] = [
      { from: 'g/a', to: 'provider:p1', d: 'M10 10 C20 10 20 32 30 32', broken: false },
    ];
    const brokenChanged: RoutingWire[] = [
      { from: 'g/a', to: 'provider:p1', d: 'M10 10 C20 10 20 30 30 30', broken: true },
    ];

    expect(sameWires(prev, identical)).toBe(true);
    expect(sameWires(prev, moved)).toBe(false);
    expect(sameWires(prev, brokenChanged)).toBe(false);
    expect(sameWires(prev, [])).toBe(false);
  });
});

describe('M4b F19: shared desktop-host-cache single-flight, WeakMap isolation, rejection safety & writes', () => {
  test('deduplicates concurrent loads across subscribers, isolates per bridge, and updates on write/invalidate', async () => {
    let resolveA!: (value: DesktopHostStatus | null) => void;
    const bridgeA = makeHostBridge(
      () =>
        new Promise<DesktopHostStatus | null>((resolve) => {
          resolveA = resolve;
        }),
    );
    const bridgeB = makeHostBridge(async () => makeHostStatus('local'));

    const p1 = loadCachedHostStatus(bridgeA);
    const p2 = loadCachedHostStatus(bridgeA);
    expect(bridgeA.statusSpy).toHaveBeenCalledTimes(1);

    let observedActiveId: string | null = null;
    function HostProbe({ bridge }: { bridge: DesktopHostBridge }) {
      const status = useCachedHostStatus(bridge);
      observedActiveId = status?.activeId ?? null;
      return createElement('div', null, observedActiveId ?? 'none');
    }

    const { host } = installPresenceDom({ localStorage: createMemoryStorage() });
    const root = createRoot(host as HTMLElement);
    roots.push(root);
    act(() => {
      root.render(createElement(HostProbe, { bridge: bridgeA }));
    });
    expect(bridgeA.statusSpy).toHaveBeenCalledTimes(1);
    expect(observedActiveId).toBeNull();

    const resolvedStatus = makeHostStatus('remote-1');
    await act(async () => {
      resolveA(resolvedStatus);
      await Promise.all([p1, p2]);
    });
    expect(observedActiveId).toBe('remote-1');
    expect(bridgeA.statusSpy).toHaveBeenCalledTimes(1);

    expect(await loadCachedHostStatus(bridgeA)).toEqual(resolvedStatus);
    expect(bridgeA.statusSpy).toHaveBeenCalledTimes(1);

    const statusB = await loadCachedHostStatus(bridgeB);
    expect(statusB?.activeId).toBe('local');
    expect(bridgeB.statusSpy).toHaveBeenCalledTimes(1);

    act(() => {
      writeCachedHostStatus(bridgeA, makeHostStatus('local'));
    });
    expect(observedActiveId).toBe('local');

    invalidateCachedHostStatus(bridgeA);
    let resolveReload!: (value: DesktopHostStatus | null) => void;
    bridgeA.statusSpy.mockImplementationOnce(
      () =>
        new Promise<DesktopHostStatus | null>((resolve) => {
          resolveReload = resolve;
        }),
    );
    const reloadPromise = loadCachedHostStatus(bridgeA);
    expect(bridgeA.statusSpy).toHaveBeenCalledTimes(2);
    await act(async () => {
      resolveReload(makeHostStatus('remote-1'));
      await reloadPromise;
    });
    expect(observedActiveId).toBe('remote-1');
  });

  test('handles rejected host and unlock bridge promises without unhandled rejections and notifies unlock subscribers on write', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const failingHost = makeHostBridge(() => Promise.reject(new Error('host ipc offline')));
      const failingUnlock = makeUnlockBridge(() => Promise.reject(new Error('unlock ipc offline')));

      expect(await loadCachedHostStatus(failingHost)).toBeNull();
      expect(await loadCachedMacosUnlockStatus(failingUnlock)).toBeNull();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);

      let observedEnabled: boolean | null = null;
      const unlockBridge = makeUnlockBridge(async () => ({
        supported: true,
        enabled: false,
        username: null,
        defaultUsername: 'alice',
      }));
      function UnlockProbe() {
        const status = useCachedMacosUnlockStatus(unlockBridge);
        observedEnabled = status?.enabled ?? null;
        return null;
      }

      const { host } = installPresenceDom({ localStorage: createMemoryStorage() });
      const root = createRoot(host as HTMLElement);
      roots.push(root);
      await act(async () => {
        root.render(createElement(UnlockProbe));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(unlockBridge.statusSpy).toHaveBeenCalledTimes(1);
      expect(observedEnabled).toBe(false);

      act(() => {
        writeCachedMacosUnlockStatus(unlockBridge, {
          supported: true,
          enabled: true,
          username: 'alice',
          defaultUsername: 'alice',
        });
      });
      expect(observedEnabled).toBe(true);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  test('prefetchSettingsSection does not silently refetch an actively observed errored query', async () => {
    let calls = 0;
    vi.stubGlobal('window', {
      localStorage: createMemoryStorage(),
      location: { href: 'http://localhost/app/settings/remote' },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/remote/routes') {
          calls += 1;
          if (calls === 1) return new Response('boom', { status: 500 });
          return Response.json({ routes: [], environmentId: 'env-1' });
        }
        return Response.json({});
      }),
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const observer = new QueryObserver(qc, remoteRoutesQuery());
    const unsubscribe = observer.subscribe(() => {});
    await vi.waitFor(() => {
      expect(observer.getCurrentResult().isError).toBe(true);
    });
    expect(calls).toBe(1);

    prefetchSettingsSection('remote', qc);
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(calls).toBe(1);
    expect(observer.getCurrentResult().isError).toBe(true);
    unsubscribe();
  });

  test('prefetchSettingsSection remote skips devices and pairing when ownerPasswordState reports available=false', async () => {
    const requested: string[] = [];
    vi.stubGlobal('window', {
      localStorage: createMemoryStorage(),
      location: { href: 'http://localhost/app' },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        requested.push(url);
        if (url === '/api/remote/sign-in-password') {
          return Response.json({ available: false, set: false });
        }
        return Response.json({});
      }),
    );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    prefetchSettingsSection('remote', qc);
    await vi.waitFor(() => {
      expect(requested).toContain('/api/remote/sign-in-password');
      expect(requested).toContain('/api/remote/routes');
      expect(requested).toContain('/api/auth/clerk/config');
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(requested).not.toContain('/api/remote/devices');
    expect(requested).not.toContain('/api/remote/pairing');
  });

  test('slow load(bridge) resolving after faster load(bridge, true) never regresses cached or subscribed status', async () => {
    let resolveSlow!: (value: DesktopHostStatus | null) => void;
    let resolveForced!: (value: DesktopHostStatus | null) => void;
    let calls = 0;
    const bridge = makeHostBridge(() => {
      calls += 1;
      if (calls === 1) {
        return new Promise<DesktopHostStatus | null>((resolve) => {
          resolveSlow = resolve;
        });
      }
      return new Promise<DesktopHostStatus | null>((resolve) => {
        resolveForced = resolve;
      });
    });

    let observedActiveId: string | null = null;
    function HostProbe() {
      const status = useCachedHostStatus(bridge);
      observedActiveId = status?.activeId ?? null;
      return createElement('div', null, observedActiveId ?? 'none');
    }

    const { host } = installPresenceDom({ localStorage: createMemoryStorage() });
    const root = mountLayoutRoot(host);
    act(() => {
      root.render(createElement(HostProbe));
    });
    const pSlow = loadCachedHostStatus(bridge);
    expect(bridge.statusSpy).toHaveBeenCalledTimes(1);

    const pForced = loadCachedHostStatus(bridge, true);
    expect(bridge.statusSpy).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveForced(makeHostStatus('forced-new'));
      expect((await pForced)?.activeId).toBe('forced-new');
    });
    expect(observedActiveId).toBe('forced-new');

    await act(async () => {
      resolveSlow(makeHostStatus('stale-old'));
      expect((await pSlow)?.activeId).toBe('forced-new');
    });
    expect(observedActiveId).toBe('forced-new');
    expect((await loadCachedHostStatus(bridge))?.activeId).toBe('forced-new');
    expect(bridge.statusSpy).toHaveBeenCalledTimes(2);
  });

  test('slow load(bridge) rejecting after faster load(bridge, true) preserves forced status without unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      let rejectSlow!: (reason?: unknown) => void;
      let resolveForced!: (value: DesktopHostStatus | null) => void;
      let calls = 0;
      const bridge = makeHostBridge(() => {
        calls += 1;
        if (calls === 1) {
          return new Promise<DesktopHostStatus | null>((_resolve, reject) => {
            rejectSlow = reject;
          });
        }
        return new Promise<DesktopHostStatus | null>((resolve) => {
          resolveForced = resolve;
        });
      });

      let observedActiveId: string | null = null;
      function HostProbe() {
        const status = useCachedHostStatus(bridge);
        observedActiveId = status?.activeId ?? null;
        return createElement('div', null, observedActiveId ?? 'none');
      }

      const { host } = installPresenceDom({ localStorage: createMemoryStorage() });
      const root = mountLayoutRoot(host);
      act(() => {
        root.render(createElement(HostProbe));
      });
      const pSlow = loadCachedHostStatus(bridge);
      const pForced = loadCachedHostStatus(bridge, true);
      expect(bridge.statusSpy).toHaveBeenCalledTimes(2);

      await act(async () => {
        resolveForced(makeHostStatus('forced-ok'));
        expect((await pForced)?.activeId).toBe('forced-ok');
      });
      expect(observedActiveId).toBe('forced-ok');

      await act(async () => {
        rejectSlow(new Error('old timeout'));
        expect((await pSlow)?.activeId).toBe('forced-ok');
        await new Promise<void>((resolve) => setImmediate(resolve));
      });
      expect(unhandled).toEqual([]);
      expect(observedActiveId).toBe('forced-ok');
      expect((await loadCachedHostStatus(bridge))?.activeId).toBe('forced-ok');
      expect(bridge.statusSpy).toHaveBeenCalledTimes(2);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  test('sync throw clears inflight without poisoning cache and transient rejection recovers on subsequent non-forced load', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      let resolveOld!: (value: DesktopHostStatus | null) => void;
      let syncCalls = 0;
      const syncThrowBridge = makeHostBridge(() => {
        syncCalls += 1;
        if (syncCalls === 1) {
          return new Promise<DesktopHostStatus | null>((resolve) => {
            resolveOld = resolve;
          });
        }
        if (syncCalls === 2) {
          throw new Error('sync bridge throw');
        }
        return Promise.resolve(makeHostStatus('after-sync-throw'));
      });

      const oldPromise = loadCachedHostStatus(syncThrowBridge);
      expect(await loadCachedHostStatus(syncThrowBridge, true)).toBeNull();
      resolveOld(makeHostStatus('stale-before-throw'));
      await oldPromise;

      const afterSync = await loadCachedHostStatus(syncThrowBridge);
      expect(afterSync?.activeId).toBe('after-sync-throw');
      expect(syncThrowBridge.statusSpy).toHaveBeenCalledTimes(3);

      let transientHostCalls = 0;
      const transientHostBridge = makeHostBridge(() => {
        transientHostCalls += 1;
        if (transientHostCalls === 1) return Promise.reject(new Error('transient host offline'));
        return Promise.resolve(makeHostStatus('recovered-host'));
      });

      let observedActiveId: string | null = null;
      function TransientHostProbe() {
        const status = useCachedHostStatus(transientHostBridge);
        observedActiveId = status?.activeId ?? null;
        return createElement('div', null, observedActiveId ?? 'none');
      }

      const { host } = installPresenceDom({ localStorage: createMemoryStorage() });
      const root = mountLayoutRoot(host);
      await act(async () => {
        root.render(createElement(TransientHostProbe));
        await Promise.resolve();
        await Promise.resolve();
        await new Promise<void>((resolve) => setImmediate(resolve));
      });
      expect(transientHostBridge.statusSpy).toHaveBeenCalledTimes(1);
      expect(observedActiveId).toBeNull();

      await act(async () => {
        const recovered = await loadCachedHostStatus(transientHostBridge);
        expect(recovered?.activeId).toBe('recovered-host');
      });
      expect(transientHostBridge.statusSpy).toHaveBeenCalledTimes(2);
      expect(observedActiveId).toBe('recovered-host');

      let transientUnlockCalls = 0;
      const transientUnlockBridge = makeUnlockBridge(() => {
        transientUnlockCalls += 1;
        if (transientUnlockCalls === 1) return Promise.reject(new Error('transient unlock offline'));
        return Promise.resolve({
          supported: true,
          enabled: true,
          username: 'owner',
          defaultUsername: 'owner',
        });
      });

      expect(await loadCachedMacosUnlockStatus(transientUnlockBridge)).toBeNull();
      const recoveredUnlock = await loadCachedMacosUnlockStatus(transientUnlockBridge);
      expect(recoveredUnlock?.enabled).toBe(true);
      expect(transientUnlockBridge.statusSpy).toHaveBeenCalledTimes(2);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('M4b F19 Round 2: useQuotaTime self-rearming, SegmentedRadio shrink cleanup, and RemoteAccessPage retry', () => {
  function wrapQuotaTree(child: ReactNode): ReactNode {
    return createElement(I18nProvider, {
      initialLocale: 'zh',
      children: createElement(LiveDataContext.Provider, {
        value: {
          live: true,
          teamId: undefined,
          userName: 'Owner',
          user: { displayName: 'Owner', avatarUrl: null },
          instanceQuery: undefined,
        },
        children: child,
      }),
    });
  }

  test('QuotaSection rolls over >24.85d billing_period windows, self-rearms on early timer wakeup, and avoids timer churn across parent re-renders', async () => {
    vi.useFakeTimers({ now: 0 });
    const { host } = installLayoutDom();
    const root = mountLayoutRoot(host);

    const thirtyDaysMs = 30 * 86_400_000;
    act(() => {
      root.render(
        wrapQuotaTree(
          createElement(QuotaSection, {
            id: 'sub-monthly',
            kind: 'claude',
            now: 0,
            windows: [
              {
                name: 'billing_period',
                utilization: 0.5,
                observedAt: 0,
                resetsAt: thirtyDaysMs,
              },
            ],
          }),
        ),
      );
    });
    expect(findLayoutTestId(host, 'subscription-quota')).toBeDefined();

    await act(async () => {
      vi.advanceTimersByTime(2_147_483_647);
    });
    expect(findLayoutTestId(host, 'subscription-quota')).toBeDefined();

    await act(async () => {
      vi.advanceTimersByTime(thirtyDaysMs - 2_147_483_647);
    });
    expect(findLayoutTestId(host, 'subscription-quota')).toBeUndefined();

    await act(async () => {
      root.unmount();
    });
    roots.pop();

    vi.setSystemTime(0);
    const earlyDom = installLayoutDom();
    const earlyRoot = mountLayoutRoot(earlyDom.host);
    act(() => {
      earlyRoot.render(
        wrapQuotaTree(
          createElement(QuotaSection, {
            id: 'sub-early',
            kind: 'claude',
            now: 0,
            windows: [
              {
                name: 'five_hour',
                utilization: 0.3,
                observedAt: 0,
                resetsAt: 10_000,
              },
            ],
          }),
        ),
      );
    });
    expect(findLayoutTestId(earlyDom.host, 'subscription-quota')).toBeDefined();

    vi.setSystemTime(-2);
    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    expect(Date.now()).toBe(9_998);
    expect(findLayoutTestId(earlyDom.host, 'subscription-quota')).toBeDefined();

    await act(async () => {
      vi.advanceTimersByTime(2);
    });
    expect(Date.now()).toBe(10_000);
    expect(findLayoutTestId(earlyDom.host, 'subscription-quota')).toBeUndefined();

    await act(async () => {
      earlyRoot.unmount();
    });
    roots.pop();

    vi.setSystemTime(0);
    const churnDom = installLayoutDom();
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    const churnRoot = mountLayoutRoot(churnDom.host);
    const stableWindows = [
      {
        name: 'five_hour',
        utilization: 0.2,
        observedAt: 0,
        resetsAt: 60_000,
      },
    ];
    act(() => {
      churnRoot.render(
        wrapQuotaTree(
          createElement(QuotaSection, {
            id: 'sub-churn',
            kind: 'claude',
            now: 0,
            windows: stableWindows,
          }),
        ),
      );
    });
    const setCallsAfterMount = setTimeoutSpy.mock.calls.filter(([, delay]) => delay === 60_000).length;
    const clearCallsAfterMount = clearTimeoutSpy.mock.calls.length;
    expect(setCallsAfterMount).toBe(1);

    for (let step = 1; step <= 5; step += 1) {
      const nextNow = step * 1_000;
      vi.setSystemTime(nextNow);
      act(() => {
        churnRoot.render(
          wrapQuotaTree(
            createElement(QuotaSection, {
              id: 'sub-churn',
              kind: 'claude',
              now: nextNow,
              windows: stableWindows,
            }),
          ),
        );
      });
    }
    expect(setTimeoutSpy.mock.calls.filter(([, delay]) => delay === 60_000).length).toBe(
      setCallsAfterMount,
    );
    expect(clearTimeoutSpy.mock.calls.length).toBe(clearCallsAfterMount);

    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    expect(findLayoutTestId(churnDom.host, 'subscription-quota')).toBeUndefined();
  });

  test('SegmentedRadio pure shrink 3->2 trims option refs in layout effect without render-time mutation', () => {
    const { host, reads, triggerResize } = installLayoutDom();
    const captured: { refs: unknown[] | null } = { refs: null };
    const origFlatMap = Array.prototype.flatMap;
    vi.spyOn(Array.prototype, 'flatMap').mockImplementation(function <T, U>(
      this: T[],
      callback: (value: T, index: number, array: T[]) => U | readonly U[],
      thisArg?: unknown,
    ) {
      if (this.some((item) => item instanceof LayoutEl)) {
        captured.refs = this;
      }
      return origFlatMap.call(this, callback, thisArg);
    });

    const threeOptions: SegmentedOption<'a' | 'b' | 'c'>[] = [
      { value: 'a', label: 'Alpha' },
      { value: 'b', label: 'Beta' },
      { value: 'c', label: 'Gamma' },
    ];
    const twoOptions: SegmentedOption<'a' | 'b' | 'c'>[] = [
      { value: 'a', label: 'Alpha' },
      { value: 'b', label: 'Beta' },
    ];
    const seenLengthDuringRender: Array<number | null> = [];

    function Harness({ options }: { options: readonly SegmentedOption<'a' | 'b' | 'c'>[] }) {
      const sibling = createElement(function RenderProbe() {
        seenLengthDuringRender.push(captured.refs?.length ?? null);
        return null;
      });
      return createElement(
        'div',
        null,
        createElement(SegmentedRadio<'a' | 'b' | 'c'>, {
          value: 'a',
          options,
          onChange: () => {},
          label: 'Mode',
        }),
        sibling,
      );
    }

    const root = mountLayoutRoot(host);
    act(() => {
      root.render(createElement(Harness, { options: threeOptions }));
    });
    expect(captured.refs).not.toBeNull();
    expect(captured.refs?.length).toBe(3);
    expect(captured.refs?.every((item) => item instanceof LayoutEl)).toBe(true);
    const indicatorAfterMount = walkLayoutEls(host).find(
      (node) => node.getAttribute('data-segmented') === 'indicator',
    );
    expect(indicatorAfterMount?.style.width).toBe('80px');

    const readsAfterMount = { ...reads };
    for (let i = 0; i < 3; i += 1) {
      act(() => {
        root.render(
          createElement(Harness, {
            options: threeOptions.map((option) => ({ ...option })),
          }),
        );
      });
    }
    expect(reads.offsetWidth).toBe(readsAfterMount.offsetWidth);
    expect(reads.offsetTop).toBe(readsAfterMount.offsetTop);

    seenLengthDuringRender.length = 0;
    act(() => {
      root.render(createElement(Harness, { options: twoOptions }));
    });
    expect(seenLengthDuringRender).toEqual([3]);
    expect(captured.refs?.length).toBe(2);
    expect(captured.refs?.every((item) => item instanceof LayoutEl)).toBe(true);

    act(() => {
      triggerResize();
    });
    expect(captured.refs?.length).toBe(2);
    expect(captured.refs?.every((item) => item instanceof LayoutEl)).toBe(true);

    act(() => {
      root.render(createElement(Harness, { options: [] }));
    });
    expect(captured.refs?.length).toBe(0);
    expect(
      walkLayoutEls(host).find((node) => node.getAttribute('data-segmented') === 'indicator'),
    ).toBeUndefined();
  });

  test('RemoteAccessPage retry refetches only routes when siblings succeeded and refetches errored siblings after outage', async () => {
    const requested: string[] = [];
    let routesShouldFail = true;
    let siblingsShouldFail = false;

    const { host } = installLayoutDom();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        requested.push(url);
        if (url === '/api/remote/routes') {
          if (routesShouldFail) return new Response('routes down', { status: 500 });
          return Response.json({
            routes: [{ kind: 'lan', url: 'http://192.168.1.5:8787' }],
            environmentId: 'env-1',
          });
        }
        if (url === '/api/remote/sign-in-password') {
          if (siblingsShouldFail) return new Response('pw down', { status: 500 });
          return Response.json({ available: false, set: false });
        }
        if (url === '/api/auth/clerk/config') {
          if (siblingsShouldFail) return new Response('clerk down', { status: 500 });
          return Response.json({ enabled: false, issuer: null, publishableKey: null });
        }
        if (url === '/api/remote/devices') {
          if (siblingsShouldFail) return new Response('devices down', { status: 500 });
          return Response.json([]);
        }
        if (url === '/api/remote/pairing') {
          if (siblingsShouldFail) return new Response('grants down', { status: 500 });
          return Response.json([]);
        }
        return Response.json({});
      }),
    );

    const mountRemote = (client: QueryClient, container: LayoutEl) => {
      const root = mountLayoutRoot(container);
      act(() => {
        root.render(
          createElement(I18nProvider, {
            initialLocale: 'zh',
            children: createElement(QueryClientProvider, {
              client,
              children: createElement(LiveDataContext.Provider, {
                value: {
                  live: true,
                  teamId: 'team-1',
                  userName: 'Owner',
                  user: { displayName: 'Owner', avatarUrl: null },
                  instanceQuery: undefined,
                },
                children: createElement(MemoryRouter, {
                  initialEntries: ['/app/settings/remote'],
                  children: createElement(
                    TooltipProvider,
                    null,
                    createElement(
                      EmbeddedShell.Provider,
                      { value: { titleMetaSlot: null, active: true } },
                      createElement(RemoteAccessPage),
                    ),
                  ),
                }),
              }),
            }),
          }),
        );
      });
      return root;
    };

    const singleFailClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const singleRoot = mountRemote(singleFailClient, host);
    await vi.waitFor(() => {
      expect(findLayoutTestId(host, 'query-error')).toBeDefined();
    });
    const countOf = (path: string) => requested.filter((url) => url === path).length;
    expect(countOf('/api/remote/routes')).toBe(1);
    expect(countOf('/api/remote/sign-in-password')).toBe(1);
    expect(countOf('/api/auth/clerk/config')).toBe(1);

    routesShouldFail = false;
    const retryBtn1 = walkLayoutEls(host).find(
      (node) => node.tagName === 'BUTTON' && node.textContent.includes('重试'),
    );
    expect(retryBtn1).toBeDefined();
    if (retryBtn1 !== undefined) clickLayoutEl(host, retryBtn1);

    await vi.waitFor(() => {
      expect(findLayoutTestId(host, 'remote-routes-section')).toBeDefined();
    });
    expect(countOf('/api/remote/routes')).toBe(2);
    expect(countOf('/api/remote/sign-in-password')).toBe(1);
    expect(countOf('/api/auth/clerk/config')).toBe(1);

    await act(async () => {
      singleRoot.unmount();
    });
    roots.pop();

    requested.length = 0;
    routesShouldFail = true;
    siblingsShouldFail = true;
    const outageDom = installLayoutDom();
    const outageClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    mountRemote(outageClient, outageDom.host);
    await vi.waitFor(() => {
      expect(findLayoutTestId(outageDom.host, 'query-error')).toBeDefined();
      expect(countOf('/api/remote/routes')).toBe(1);
      expect(countOf('/api/remote/sign-in-password')).toBe(1);
      expect(countOf('/api/auth/clerk/config')).toBe(1);
      expect(countOf('/api/remote/devices')).toBe(1);
      expect(countOf('/api/remote/pairing')).toBe(1);
    });

    routesShouldFail = false;
    siblingsShouldFail = false;
    const retryBtn2 = walkLayoutEls(outageDom.host).find(
      (node) => node.tagName === 'BUTTON' && node.textContent.includes('重试'),
    );
    expect(retryBtn2).toBeDefined();
    if (retryBtn2 !== undefined) clickLayoutEl(outageDom.host, retryBtn2);

    await vi.waitFor(() => {
      expect(findLayoutTestId(outageDom.host, 'remote-routes-section')).toBeDefined();
      expect(countOf('/api/remote/routes')).toBe(2);
      expect(countOf('/api/remote/sign-in-password')).toBe(2);
      expect(countOf('/api/auth/clerk/config')).toBe(2);
      expect(countOf('/api/remote/devices')).toBe(2);
      expect(countOf('/api/remote/pairing')).toBe(2);
    });
  });
});
