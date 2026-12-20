import { toMachineView } from '../src/api/machine-view.js';
import { mapMachines } from '../src/api/mappers-resources.js';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { MachineRecord } from '@cairn/shared';
import { environmentManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  act,
  createElement,
  type ReactNode,
  Suspense,
} from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, describe, expect, test, vi } from 'vitest';

const memoryPanelControl = vi.hoisted(() => ({
  deferred: null as { promise: Promise<{ MemoryPanel: () => ReactNode }>; resolve: () => void } | null,
}));

vi.mock('../src/coordinator/memory-panel.js', async () => {
  if (memoryPanelControl.deferred !== null) {
    return memoryPanelControl.deferred.promise;
  }
  return {
    MemoryPanel: () => createElement('div', { 'data-testid': 'memory-panel-loaded' }, 'loaded'),
  };
});

import { LiveDataContext } from '../src/api/provider.js';
import { ComputersTab } from '../src/board/machines-panel.js';
import { HomeC } from '../src/board/home-c.js';
import { ChiefStreamRow } from '../src/coordinator/chief-message-rows.js';
import { channelHref } from '../src/coordinator/report-route.js';
import type { ChiefSurface } from '../src/coordinator/use-chief-surface.js';
import { MessageScroller, MessageScrollerProvider } from '../src/components/ui/message-scroller.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { ChatMarkdown } from '../src/detail/chat-markdown.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { ImPairingRequestBanner } from '../src/overlay/im-pairing-request-banner.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

class DomText {
  nodeType = 3;
  parentNode: DomEl | null = null;
  ownerDocument: DomDoc | null = null;
  childNodes: never[] = [];
  constructor(public data: string) {}
  get nodeValue() {
    return this.data;
  }
  set nodeValue(value: string) {
    this.data = value;
  }
  get textContent() {
    return this.data;
  }
  set textContent(value: string) {
    this.data = value;
  }
}

interface StyleTracker {
  widthAssignments: string[];
  floorWrites: string[];
  setProperty: (key: string, value: string) => void;
  removeProperty: (key: string) => void;
  getPropertyValue: (key: string) => string;
  width: string;
  [prop: string]: unknown;
}

function createTrackedStyle(): StyleTracker {
  const props = new Map<string, string>();
  const widthAssignments: string[] = [];
  const floorWrites: string[] = [];
  let widthVal = '';
  const style: StyleTracker = {
    widthAssignments,
    floorWrites,
    setProperty(key: string, value: string) {
      props.set(key, String(value));
      if (key === '--md-table-floor') floorWrites.push(String(value));
    },
    removeProperty(key: string) {
      props.delete(key);
    },
    getPropertyValue(key: string) {
      return props.get(key) ?? '';
    },
    get width() {
      return widthVal;
    },
    set width(value: string) {
      widthAssignments.push(String(value));
      widthVal = value;
    },
  };
  return style;
}

class DomClassList {
  constructor(private el: DomEl) {}
  private tokens(): string[] {
    return this.el.className
      .split(/\s+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  contains(token: string): boolean {
    return this.tokens().includes(token);
  }
  add(...names: string[]): void {
    const set = new Set(this.tokens());
    for (const name of names) set.add(name);
    this.el.className = [...set].join(' ');
  }
  remove(...names: string[]): void {
    const drop = new Set(names);
    this.el.className = this.tokens()
      .filter((token) => !drop.has(token))
      .join(' ');
  }
  toggle(token: string, force?: boolean): boolean {
    const has = this.contains(token);
    const next = force ?? !has;
    if (next) this.add(token);
    else this.remove(token);
    return next;
  }
}

interface DomEvent {
  type: string;
  target: DomEl;
  currentTarget: DomEl;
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

class DomEl {
  nodeType = 1;
  childNodes: Array<DomEl | DomText> = [];
  attributes = new Map<string, string>();
  listeners = new Map<string, Array<(event: DomEvent) => void>>();
  style = createTrackedStyle();
  classList = new DomClassList(this);
  parentNode: DomEl | null = null;
  ownerDocument: DomDoc | null = null;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  disabled = false;
  inert = false;
  hidden = false;
  scrollTop = 0;
  scrollLeft = 0;
  scrollHeight = 600;
  clientHeight = 600;
  scrollWidth = 600;
  clientWidth = 600;
  offsetHeight = 600;
  offsetWidth = 600;
  value = '';
  isContentEditable = false;
  toggleAttributeCalls: Array<{ key: string; force: boolean | undefined }> = [];
  computedStyleOverride: Partial<CSSStyleDeclaration> = {};

  constructor(readonly tagName: string) {}
  get nodeName() {
    return this.tagName;
  }
  get isConnected(): boolean {
    let cur: DomEl | null = this;
    while (cur !== null) {
      if (cur.ownerDocument?.body === cur || cur.tagName === 'HTML') return true;
      cur = cur.parentNode;
    }
    return false;
  }
  get parentElement(): DomEl | null {
    return this.parentNode;
  }
  get offsetParent(): DomEl | null {
    return this.parentNode;
  }
  get children(): DomEl[] & { item(index: number): DomEl | null } {
    const list = this.childNodes.filter((n): n is DomEl => n instanceof DomEl);
    return Object.assign(list, { item: (index: number) => list[index] ?? null });
  }
  get lastElementChild(): DomEl | null {
    return this.children.at(-1) ?? null;
  }
  get childElementCount(): number {
    return this.children.length;
  }
  get firstChild(): DomEl | DomText | null {
    return this.childNodes[0] ?? null;
  }
  get nextSibling(): DomEl | DomText | null {
    const siblings = this.parentNode?.childNodes;
    if (siblings === undefined) return null;
    return siblings[siblings.indexOf(this) + 1] ?? null;
  }
  get dataset(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of this.attributes) {
      if (!k.startsWith('data-')) continue;
      const camel = k.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
      out[camel] = v;
    }
    return out;
  }
  setAttribute(key: string, value: string) {
    if (key === 'hidden') this.hidden = true;
    this.attributes.set(key, String(value));
  }
  getAttribute(key: string) {
    if (key === 'hidden' && this.hidden) return '';
    return this.attributes.get(key) ?? null;
  }
  removeAttribute(key: string) {
    if (key === 'hidden') this.hidden = false;
    this.attributes.delete(key);
  }
  toggleAttribute(key: string, force?: boolean): boolean {
    this.toggleAttributeCalls.push({ key, force });
    const present = this.attributes.has(key);
    const next = force ?? !present;
    if (next) this.attributes.set(key, '');
    else this.attributes.delete(key);
    return next;
  }
  hasAttribute(key: string) {
    if (key === 'hidden' && this.hidden) return true;
    return this.attributes.has(key);
  }
  getAttributeNames() {
    return [...this.attributes.keys()];
  }
  remove() {
    this.parentNode?.removeChild(this);
  }
  replaceChildren(...nodes: Array<DomEl | DomText | string>) {
    for (const child of [...this.childNodes]) {
      if (child instanceof DomEl || child instanceof DomText) child.parentNode = null;
    }
    this.childNodes = [];
    for (const node of nodes) {
      if (typeof node === 'string') {
        if (this.ownerDocument !== null) this.appendChild(this.ownerDocument.createTextNode(node));
      } else {
        this.appendChild(node);
      }
    }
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
  contains(node: unknown): boolean {
    if (node === this) return true;
    for (const child of this.childNodes) {
      if (child === node) return true;
      if (child instanceof DomEl && child.contains(node)) return true;
    }
    return false;
  }
  matches(selector: string): boolean {
    for (const part of selector.split(',').map((s) => s.trim())) {
      if (part === '') continue;
      if (part.startsWith('[') && part.endsWith(']')) {
        const inner = part.slice(1, -1);
        const eq = inner.indexOf('=');
        if (eq < 0) {
          if (this.hasAttribute(inner)) return true;
        } else {
          const attr = inner.slice(0, eq);
          const rawVal = inner.slice(eq + 1).replace(/^["']|["']$/g, '');
          if (this.getAttribute(attr) === rawVal) return true;
        }
      } else if (part.startsWith('.')) {
        if (this.classList.contains(part.slice(1))) return true;
      } else if (this.tagName.toLowerCase() === part.toLowerCase()) {
        return true;
      }
    }
    return false;
  }
  closest(selector: string): DomEl | null {
    let cur: DomEl | null = this;
    while (cur !== null) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  querySelectorAll(selector: string): DomEl[] {
    const out: DomEl[] = [];
    const visit = (el: DomEl) => {
      for (const child of el.children) {
        if (child.matches(selector)) out.push(child);
        visit(child);
      }
    };
    visit(this);
    return out;
  }
  querySelector(selector: string): DomEl | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  getBoundingClientRect() {
    return {
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: this.clientWidth,
      bottom: this.clientHeight,
      width: this.clientWidth,
      height: this.clientHeight,
      toJSON: () => ({}),
    };
  }
  focus() {}
  scrollTo() {}
  checkVisibility() {
    return !this.hidden;
  }
  appendChild<T extends DomEl | DomText>(node: T): T {
    return this.insertBefore(node, null);
  }
  insertBefore<T extends DomEl | DomText>(node: T, ref: DomEl | DomText | null): T {
    node.parentNode?.removeChild(node);
    node.parentNode = this;
    const index = ref === null ? -1 : this.childNodes.indexOf(ref);
    if (index === -1) this.childNodes.push(node);
    else this.childNodes.splice(index, 0, node);
    return node;
  }
  removeChild<T extends DomEl | DomText>(node: T): T {
    const index = this.childNodes.indexOf(node);
    if (index >= 0) this.childNodes.splice(index, 1);
    node.parentNode = null;
    return node;
  }
  addEventListener(type: string, fn: (event: DomEvent) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, fn: (event: DomEvent) => void) {
    this.listeners.set(
      type,
      (this.listeners.get(type) ?? []).filter((entry) => entry !== fn),
    );
  }
  dispatch(type: string, target: DomEl = this) {
    const event: DomEvent = {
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

class DomDoc extends DomEl {
  override nodeType = 9;
  documentElement: DomEl;
  body: DomEl;
  defaultView: Record<string, unknown> | null = null;
  activeElement: DomEl | null = null;
  visibilityState: 'visible' | 'hidden' = 'visible';
  private docListeners = new Map<string, Set<(event: DomEvent) => void>>();
  constructor() {
    super('#document');
    this.documentElement = new DomEl('HTML');
    this.documentElement.ownerDocument = this;
    this.body = new DomEl('BODY');
    this.body.ownerDocument = this;
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
  }
  hasFocus() {
    return true;
  }
  createElement(tag: string) {
    const el = new DomEl(tag.toUpperCase());
    el.ownerDocument = this;
    return el;
  }
  createElementNS(_ns: string, tag: string) {
    return this.createElement(tag);
  }
  createTextNode(text: string) {
    const node = new DomText(text);
    node.ownerDocument = this;
    return node;
  }
  override addEventListener(type: string, fn: (event: DomEvent) => void) {
    const set = this.docListeners.get(type) ?? new Set();
    set.add(fn);
    this.docListeners.set(type, set);
  }
  override removeEventListener(type: string, fn: (event: DomEvent) => void) {
    this.docListeners.get(type)?.delete(fn);
  }
  dispatchDocEvent(type: string) {
    const event: DomEvent = {
      type,
      target: this,
      currentTarget: this,
      bubbles: true,
      cancelable: true,
      button: 0,
      buttons: 0,
      detail: 0,
      timeStamp: 0,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {},
    };
    for (const fn of [...(this.docListeners.get(type) ?? [])]) fn(event);
  }
}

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

function walkEls(root: DomEl): DomEl[] {
  const out: DomEl[] = [root];
  for (const child of root.children) out.push(...walkEls(child));
  return out;
}

function clickEl(root: DomEl, target: DomEl): void {
  const delegate = walkEls(root).find((node) => node.listeners.has('click')) ?? root;
  act(() => {
    delegate.dispatch('click', target);
  });
}

const sharedObservedResizeTargets: DomEl[] = [];
const sharedResizeCallbacks = new Set<{
  cb: ResizeObserverCallback;
  targets: Set<DomEl>;
  observer: ResizeObserver;
}>();

function installTestDom(pathname = '/app') {
  const doc = new DomDoc();
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  const winListeners = new Map<string, Set<() => void>>();
  let nextFrameId = 1;
  const rafQueue = new Map<number, (ts: number) => void>();
  const storage = createMemoryStorage();
  sharedObservedResizeTargets.length = 0;
  const observedResizeTargets = sharedObservedResizeTargets;
  const resizeCallbacks = sharedResizeCallbacks;

  const win: Record<string, unknown> = {
    location: { pathname, search: '', href: `https://cairn.local${pathname}` },
    history: { state: { idx: 0 } },
    innerWidth: 1280,
    innerHeight: 800,
    document: doc,
    localStorage: storage,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
    matchMedia: (query: string) => ({
      matches: query.includes('min-width:'),
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
    addEventListener: (type: string, fn: () => void) => {
      const set = winListeners.get(type) ?? new Set();
      set.add(fn);
      winListeners.set(type, set);
    },
    removeEventListener: (type: string, fn: () => void) => {
      winListeners.get(type)?.delete(fn);
    },
    dispatchEvent: (event: { type: string }) => {
      for (const fn of [...(winListeners.get(event.type) ?? [])]) fn();
    },
    requestAnimationFrame: (cb: (ts: number) => void) => {
      const id = nextFrameId++;
      rafQueue.set(id, cb);
      return id;
    },
    cancelAnimationFrame: (id: number) => {
      rafQueue.delete(id);
    },
  };

  const getComputedStyleStub = (target: DomEl) => ({
    display: 'block',
    width: 'auto',
    flexDirection: 'row',
    alignItems: 'stretch',
    alignSelf: 'auto',
    flexGrow: '0',
    paddingLeft: '0px',
    paddingRight: '0px',
    paddingBottom: '0px',
    borderLeftWidth: '0px',
    borderRightWidth: '0px',
    borderTopLeftRadius: '18px',
    fontSize: '14px',
    lineHeight: '22px',
    ...target.computedStyleOverride,
  });

  const trackedResizeObserver = class {
    private targets = new Set<DomEl>();
    private record: {
      cb: ResizeObserverCallback;
      targets: Set<DomEl>;
      observer: ResizeObserver;
    };
    constructor(cb: ResizeObserverCallback) {
      this.record = { cb, targets: this.targets, observer: this };
      resizeCallbacks.add(this.record);
    }
    observe(target: unknown) {
      const el = target as DomEl;
      this.targets.add(el);
      observedResizeTargets.push(el);
    }
    unobserve(target: unknown) {
      this.targets.delete(target as DomEl);
    }
    disconnect() {
      this.targets.clear();
      resizeCallbacks.delete(this.record);
    }
    takeRecords(): ResizeObserverEntry[] {
      return [];
    }
  };

  const htmlIFrameClass = class HTMLIFrameElement {};
  const nodeClass = class Node {};
  const svgClass = class SVGElement {};

  win.HTMLElement = DomEl;
  win.Element = DomEl;
  win.Node = nodeClass;
  win.Text = DomText;
  win.HTMLIFrameElement = htmlIFrameClass;
  win.SVGElement = svgClass;
  win.getComputedStyle = getComputedStyleStub;
  win.ResizeObserver = trackedResizeObserver;
  doc.defaultView = win;

  vi.stubGlobal('document', doc);
  vi.stubGlobal('window', win);
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('HTMLElement', DomEl);
  vi.stubGlobal('Element', DomEl);
  vi.stubGlobal('Node', nodeClass);
  vi.stubGlobal('Text', DomText);
  vi.stubGlobal('HTMLIFrameElement', htmlIFrameClass);
  vi.stubGlobal('SVGElement', svgClass);
  vi.stubGlobal('ResizeObserver', trackedResizeObserver);
  vi.stubGlobal('navigator', { language: 'zh-CN', userAgent: 'Vitest' });
  vi.stubGlobal('requestAnimationFrame', win.requestAnimationFrame);
  vi.stubGlobal('cancelAnimationFrame', win.cancelAnimationFrame);
  vi.stubGlobal('getComputedStyle', getComputedStyleStub);

  const flushFrames = () => {
    for (let pass = 0; pass < 8 && rafQueue.size > 0; pass += 1) {
      const pending = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of pending) cb(Date.now());
    }
  };

  const asElement = (value: unknown): Element => value as Element;

  const fireResize = (target: DomEl) => {
    for (const rec of resizeCallbacks) {
      if (!rec.targets.has(target)) continue;
      const entry = {
        target: asElement(target),
        contentRect: {
          x: 0,
          y: 0,
          top: 0,
          left: 0,
          bottom: target.clientHeight,
          right: target.clientWidth,
          width: target.clientWidth,
          height: target.clientHeight,
          toJSON: () => ({}),
        },
        borderBoxSize: [{ blockSize: target.clientHeight, inlineSize: target.clientWidth }],
        contentBoxSize: [{ blockSize: target.clientHeight, inlineSize: target.clientWidth }],
        devicePixelContentBoxSize: [{ blockSize: target.clientHeight, inlineSize: target.clientWidth }],
      } as ResizeObserverEntry;
      rec.cb([entry], rec.observer);
    }
  };

  const dispatchWinEvent = (event: { type: string }) => {
    for (const fn of [...(winListeners.get(event.type) ?? [])]) fn();
  };
  win.dispatchEvent = dispatchWinEvent;

  environmentManager.setIsServer(() => false);
  return { doc, host, win, observedResizeTargets, flushFrames, fireResize, dispatchWinEvent };
}

function mountRoot(host: unknown, node: ReactNode): Root {
  const root = createRoot(host as HTMLElement);
  roots.push(root);
  act(() => {
    root.render(node);
  });
  return root;
}

function makeClient(): QueryClient {
  return new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function readyMachine(): MachineRecord {
  return {
    id: 'mach-1',
    teamId: 'team-1',
    name: 'MacBook Pro',
    hostname: 'macbook.local',
    kind: 'local',
    online: true,
    lastSeenAt: 1_760_000_000_000,
    latestCliVersion: null,
    enabledRuntimes: ['claude-code'],
    capabilities: { mcpServers: [], skills: [] },
  };
}

function readySurface(): ChiefSurface {
  return {
    load: 'ready',
    retry: () => {},
    chiefFresh: false,
    chiefUnread: 0,
    chiefBusy: false,
    chiefData: {
      bound: true,
      threadTitle: 'Coordinator',
      threadId: 'thread-1',
      stream: [{ kind: 'user', id: 'u1', text: 'hi', markdown: 'hi' }],
      quickReplies: [],
    },
    onSend: () => {},
  };
}

afterEach(async () => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root !== undefined) {
      await act(async () => {
        root.unmount();
      });
    }
  }
  memoryPanelControl.deferred = null;
  environmentManager.setIsServer(() => typeof window === 'undefined');
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('M5b F21 & F22 regressions: button suspense, drawer continuity, channel mirror, MarkdownTable & IM polling', () => {
  test('MemoryPanel mounts inside local Suspense without triggering outer DelayedRouteFrame unmount', async () => {
    let resolveMemoryPanel!: (value: { MemoryPanel: () => ReactNode }) => void;
    const deferredPromise = new Promise<{ MemoryPanel: () => ReactNode }>((resolve) => {
      resolveMemoryPanel = resolve;
    });
    memoryPanelControl.deferred = {
      promise: deferredPromise,
      resolve: () =>
        resolveMemoryPanel({
          MemoryPanel: () => createElement('div', { 'data-testid': 'memory-panel-loaded' }, 'ok'),
        }),
    };

    const { host } = installTestDom('/app');
    const qc = makeClient();
    const teamId = 'team-1';
    qc.setQueryData(['projects', teamId], []);
    qc.setQueryData(['memories', teamId], []);
    qc.setQueryData(['providers', teamId], { presets: [], providers: [], order: null });
    qc.setQueryData(['model-routing', teamId], { connections: [] });
    qc.setQueryData(['machines', teamId], [readyMachine()]);
    qc.setQueryData(['chief', teamId, null], {
      chief: { id: 'c1', teamId, userId: 'u1', agent: { agentId: 'a1' }, lastTurnAt: null },
      agentActor: null,
      context: null,
      watches: [],
      wakes: [],
      conversationModel: null,
      outage: null,
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse([])),
    );

    mountRoot(
      host,
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(QueryClientProvider, {
          client: qc,
          children: createElement(LiveDataContext.Provider, {
            value: {
              live: true,
              teamId,
              userName: 'Owner',
              user: { displayName: 'Owner', avatarUrl: null },
              instanceQuery: undefined,
            },
            children: createElement(MemoryRouter, {
              initialEntries: ['/app?pane=memory&memories=1'],
              children: createElement(TooltipProvider, {
                children: createElement(Suspense, {
                  fallback: createElement('div', { 'data-testid': 'route-loading' }, 'outer'),
                  children: createElement(HomeC, {
                    surface: readySurface(),
                    todos: [],
                    now: 1_760_000_000_000,
                    projectId: null,
                    projectName: null,
                    tasks: { entries: [], questions: [] },
                  }),
                }),
              }),
            }),
          }),
        }),
      }),
    );

    await act(async () => {
      await Promise.resolve();
    });

    const homeBefore = host.querySelector('[data-testid="home-c"]');
    expect(homeBefore).not.toBeNull();
    expect(host.querySelector('[data-testid="route-loading"]')).toBeNull();
    const memoryPanelHost = host.querySelector('[data-testid="memory-side-panel"]');
    expect(memoryPanelHost).not.toBeNull();
    expect(memoryPanelHost?.querySelector('[role="status"]')).not.toBeNull();

    await act(async () => {
      memoryPanelControl.deferred?.resolve();
      await Promise.resolve();
    });

    expect(host.querySelector('[data-testid="home-c"]')).toBe(homeBefore);
    expect(host.querySelector('[data-testid="route-loading"]')).toBeNull();
    expect(host.querySelector('[data-testid="memory-panel-loaded"]')).not.toBeNull();
  });

  test('ComputersTab renders immediately while /machines/here is pending and pauses polling when hidden or idle on HomeC', async () => {
    vi.useFakeTimers();
    const { host } = installTestDom('/app');
    const qc = makeClient();
    const teamId = 'team-1';
    qc.setQueryData(['projects', teamId], []);
    qc.setQueryData(['memories', teamId], []);
    qc.setQueryData(['providers', teamId], { presets: [], providers: [], order: null });
    qc.setQueryData(['model-routing', teamId], { connections: [] });
    qc.setQueryData(['machines', teamId], [readyMachine()]);
    qc.setQueryData(['chief', teamId, null], {
      chief: { id: 'c1', teamId, userId: 'u1', agent: { agentId: 'a1' }, lastTurnAt: null },
      agentActor: null,
      context: null,
      watches: [],
      wakes: [],
      conversationModel: null,
      outage: null,
    });

    let computersHits = 0;
    let hereHits = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/api/computers')) {
        computersHits += 1;
        return jsonResponse({ computers: [] });
      }
      if (url.includes('/machines/here')) {
        hereHits += 1;
        return new Promise<Response>(() => {});
      }
      if (url.includes('/projects') || url.includes('/todos') || url.includes('/skills')) {
        return jsonResponse([]);
      }
      if (url.includes('/api/artifacts')) {
        return jsonResponse({ entries: [] });
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    const machine = readyMachine();
    const root = mountRoot(
      host,
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(QueryClientProvider, {
          client: qc,
          children: createElement(LiveDataContext.Provider, {
            value: {
              live: true,
              teamId,
              userName: 'Owner',
              user: { displayName: 'Owner', avatarUrl: null },
              instanceQuery: undefined,
            },
            children: createElement(MemoryRouter, {
              initialEntries: ['/app?pane=machines'],
              children: createElement(TooltipProvider, {
                children: createElement(ComputersTab, {
                  machines: mapMachines([toMachineView(machine)]),
                  query: {
                    isPending: false,
                    isError: false,
                    isFetching: false,
                    refetch: async () => undefined,
                  },
                  wide: false,
                  onToggleWide: () => {},
                  active: true,
                }),
              }),
            }),
          }),
        }),
      }),
    );

    await act(async () => {
      await Promise.resolve();
    });

    expect(host.querySelector('[data-testid="computers-tab"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="runner-switcher"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="query-loading-delay"]')).toBeNull();
    expect(host.querySelector('[data-testid="query-loading"]')).toBeNull();

    act(() => {
      root.render(
        createElement(I18nProvider, {
          initialLocale: 'zh',
          children: createElement(QueryClientProvider, {
            client: qc,
            children: createElement(LiveDataContext.Provider, {
              value: {
                live: true,
                teamId,
                userName: 'Owner',
                user: { displayName: 'Owner', avatarUrl: null },
                instanceQuery: undefined,
              },
              children: createElement(MemoryRouter, {
                initialEntries: ['/app?pane=tasks'],
                children: createElement(TooltipProvider, {
                  children: createElement(ComputersTab, {
                    machines: mapMachines([toMachineView(machine)]),
                    query: {
                      isPending: false,
                      isError: false,
                      isFetching: false,
                      refetch: async () => undefined,
                    },
                    wide: false,
                    onToggleWide: () => {},
                    active: false,
                  }),
                }),
              }),
            }),
          }),
        }),
      );
    });

    const computersBeforeHiddenIdle = computersHits;
    const hereBeforeHiddenIdle = hereHits;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(25_000);
    });
    expect(computersHits).toBe(computersBeforeHiddenIdle);
    expect(hereHits).toBe(hereBeforeHiddenIdle);

    await act(async () => {
      root.unmount();
    });
    roots.pop();

    const idleHost = host.ownerDocument?.createElement('div');
    host.ownerDocument?.body.appendChild(idleHost!);
    computersHits = 0;

    mountRoot(
      idleHost,
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(QueryClientProvider, {
          client: qc,
          children: createElement(LiveDataContext.Provider, {
            value: {
              live: true,
              teamId,
              userName: 'Owner',
              user: { displayName: 'Owner', avatarUrl: null },
              instanceQuery: undefined,
            },
            children: createElement(MemoryRouter, {
              initialEntries: ['/app'],
              children: createElement(TooltipProvider, {
                children: createElement(HomeC, {
                  surface: readySurface(),
                  todos: [],
                  now: 1_760_000_000_000,
                  projectId: null,
                  projectName: null,
                  tasks: { entries: [], questions: [] },
                }),
              }),
            }),
          }),
        }),
      }),
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(computersHits).toBe(0);
  });

  test('switching conversation gives the composer fresh state and keeps the stream mounted', async () => {
    const { host } = installTestDom('/app');
    const qc = makeClient();
    const teamId = 'team-1';
    qc.setQueryData(['projects', teamId], []);
    qc.setQueryData(['memories', teamId], []);
    qc.setQueryData(['providers', teamId], { presets: [], providers: [], order: null });
    qc.setQueryData(['model-routing', teamId], { connections: [] });
    qc.setQueryData(['machines', teamId], [readyMachine()]);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse([])),
    );
    const home = (projectId: string | null, surface: ChiefSurface = readySurface()) =>
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(QueryClientProvider, {
          client: qc,
          children: createElement(LiveDataContext.Provider, {
            value: {
              live: true,
              teamId,
              userName: 'Owner',
              user: { displayName: 'Owner', avatarUrl: null },
              instanceQuery: undefined,
            },
            children: createElement(MemoryRouter, {
              initialEntries: ['/app'],
              children: createElement(TooltipProvider, {
                children: createElement(Routes, {
                  children: createElement(Route, {
                    path: '*',
                    element: createElement(HomeC, {
                      surface,
                      todos: [],
                      now: 1_760_000_000_000,
                      projectId,
                      projectName: projectId,
                      tasks: { entries: [], questions: [] },
                    }),
                  }),
                }),
              }),
            }),
          }),
        }),
      });
    const root = mountRoot(host, home(null));
    await act(async () => {
      await Promise.resolve();
    });
    const coordinatorComposer = host.querySelector('[data-testid="chief-composer-input"]');
    const coordinatorStream = host.querySelector('[data-testid="chief-body"]');
    expect(coordinatorComposer).not.toBeNull();
    expect(coordinatorStream).not.toBeNull();
    const projectSurface = readySurface();
    projectSurface.chiefData = { ...projectSurface.chiefData, threadId: 'thread-proj-1' };
    await act(async () => {
      root.render(home('proj-1', projectSurface));
      await Promise.resolve();
    });
    const projectComposer = host.querySelector('[data-testid="chief-composer-input"]');
    expect(projectComposer).not.toBeNull();
    expect(projectComposer).not.toBe(coordinatorComposer);
    expect(host.querySelector('[data-testid="chief-body"]')).toBe(coordinatorStream);

    const loading = { ...readySurface(), load: 'loading' as const };
    await act(async () => {
      root.render(home(null, loading));
      await Promise.resolve();
    });
    const loadingCoordinator = host.querySelector('[data-testid="loading-composer-input"]');
    expect(loadingCoordinator).not.toBeNull();
    await act(async () => {
      root.render(home('proj-1', loading));
      await Promise.resolve();
    });
    const loadingProject = host.querySelector('[data-testid="loading-composer-input"]');
    expect(loadingProject).not.toBeNull();
    expect(loadingProject).not.toBe(loadingCoordinator);
  });

  test('HomeC right-drawer tabs preserve visited DOM nodes in stable order with zero panel-tab-swap animations', async () => {
    const { host } = installTestDom('/app');
    const qc = makeClient();
    const teamId = 'team-1';
    qc.setQueryData(['projects', teamId], []);
    qc.setQueryData(['memories', teamId], []);
    qc.setQueryData(['providers', teamId], { presets: [], providers: [], order: null });
    qc.setQueryData(['model-routing', teamId], { connections: [] });
    qc.setQueryData(['machines', teamId], [readyMachine()]);
    qc.setQueryData(['chief', teamId, null], {
      chief: { id: 'c1', teamId, userId: 'u1', agent: { agentId: 'a1' }, lastTurnAt: null },
      agentActor: null,
      context: null,
      watches: [],
      wakes: [],
      conversationModel: null,
      outage: null,
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse([])),
    );

    mountRoot(
      host,
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(QueryClientProvider, {
          client: qc,
          children: createElement(LiveDataContext.Provider, {
            value: {
              live: true,
              teamId,
              userName: 'Owner',
              user: { displayName: 'Owner', avatarUrl: null },
              instanceQuery: undefined,
            },
            children: createElement(MemoryRouter, {
              initialEntries: ['/app?pane=tasks'],
              children: createElement(TooltipProvider, {
                children: createElement(Routes, {
                  children: createElement(Route, {
                    path: '*',
                    element: createElement(HomeC, {
                      surface: readySurface(),
                      todos: [],
                      now: 1_760_000_000_000,
                      projectId: null,
                      projectName: null,
                      tasks: { entries: [], questions: [] },
                    }),
                  }),
                }),
              }),
            }),
          }),
        }),
      }),
    );

    await act(async () => {
      await Promise.resolve();
    });

    const initialTasksBody = host.querySelector('[data-testid="drawer-body-tasks"]');
    expect(initialTasksBody).not.toBeNull();
    expect(initialTasksBody?.hidden).toBe(false);

    const computerTab = host.querySelector('[data-testid="drawer-tab-computer"]');
    expect(computerTab).not.toBeNull();
    clickEl(host, computerTab!);

    const memoryTab = host.querySelector('[data-testid="drawer-tab-memory"]');
    expect(memoryTab).not.toBeNull();
    clickEl(host, memoryTab!);

    const tasksTab = host.querySelector('[data-testid="drawer-tab-tasks"]');
    expect(tasksTab).not.toBeNull();
    clickEl(host, tasksTab!);

    const scrollContainer = host.querySelector('[data-testid="side-panel-scroll"]');
    const bodyNodes = scrollContainer?.children ?? [];
    expect(bodyNodes.map((node) => node.getAttribute('data-testid'))).toEqual([
      'drawer-body-tasks',
      'drawer-body-computer',
      'drawer-body-memory',
    ]);
    expect(bodyNodes[0]).toBe(initialTasksBody);
    expect(bodyNodes[0]?.hidden).toBe(false);
    expect(bodyNodes[1]?.hidden).toBe(true);
    expect(bodyNodes[1]?.getAttribute('aria-hidden')).toBe('true');
    expect(bodyNodes[1]?.className).toBe('hidden');
    expect(bodyNodes[2]?.hidden).toBe(true);
    expect(bodyNodes[2]?.getAttribute('aria-hidden')).toBe('true');
    expect(bodyNodes[2]?.className).toBe('hidden');

    const homeSrc = readFileSync(resolve(import.meta.dirname, '../src/board/home-c.tsx'), 'utf8');
    const motionCss = readFileSync(resolve(import.meta.dirname, '../src/styles/motion.css'), 'utf8');
    expect(homeSrc).not.toContain('panel-tab-swap');
    expect(homeSrc).not.toContain('tabSwapped');
    expect(motionCss).not.toContain('panel-tab-swap');
    expect(motionCss).not.toContain('settings-pane-swap');
    expect(motionCss).toContain('@supports not (animation-timeline: scroll())');
  });

  test('channelHref and ChannelMirrorRow preserve scenario, sim, and non-artifact pane', () => {
    expect(channelHref('proj-1')).toBe('/app?project=proj-1&chat=1');
    expect(channelHref('proj-1', '?pane=machines&scenario=demo&sim=fast')).toBe(
      '/app?scenario=demo&sim=fast&pane=machines&project=proj-1&chat=1',
    );
    expect(channelHref('proj-1', '?pane=artifact&artifact=foo')).toBe(
      '/app?project=proj-1&chat=1',
    );

    const { host } = installTestDom('/app');
    const qc = makeClient();
    const teamId = 'team-1';
    qc.setQueryData(['chiefThreads', teamId], [{ id: 'chief-proj-1', projectId: 'proj-1', title: 'cairn' }]);
    qc.setQueryData(['projects', teamId], [{ id: 'proj-1', name: 'cairn' }]);

    mountRoot(
      host,
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(QueryClientProvider, {
          client: qc,
          children: createElement(LiveDataContext.Provider, {
            value: {
              live: true,
              teamId,
              userName: 'Owner',
              user: { displayName: 'Owner', avatarUrl: null },
              instanceQuery: undefined,
            },
            children: createElement(MemoryRouter, {
              initialEntries: ['/app?pane=machines'],
              children: createElement(MessageScrollerProvider, {
                children: createElement(MessageScroller, {
                  children: createElement(ChiefStreamRow, {
                    item: {
                      kind: 'channel-mirror',
                      id: 'mirror-1',
                      todoId: 'todo-1',
                      title: '修好滚动',
                      phase: 'done',
                      fromThreadId: 'chief-proj-1',
                    },
                  }),
                }),
              }),
            }),
          }),
        }),
      }),
    );

    const link = host.querySelector('[data-testid="chief-channel-mirror"]')?.querySelector('a');
    expect(link?.getAttribute('href')).toBe('/app?pane=machines&project=proj-1&chat=1');
  });

  test('MarkdownTable never sets 100vw, measures constraining container read-only, and bails out with 0 mutations when room is unchanged', () => {
    const { doc, observedResizeTargets, flushFrames, fireResize } = installTestDom('/app');
    const messageEl = doc.createElement('div');
    messageEl.setAttribute('data-slot', 'message');
    messageEl.className = 'flex w-full';
    messageEl.clientWidth = 800;

    const messageContentEl = doc.createElement('div');
    messageContentEl.setAttribute('data-slot', 'message-content');
    messageContentEl.className = 'flex w-full flex-col';
    messageContentEl.clientWidth = 600;

    const shrinkAnchorEl = doc.createElement('div');
    shrinkAnchorEl.setAttribute('data-slot', 'message-anchor');
    shrinkAnchorEl.className = 'w-fit max-w-full';
    shrinkAnchorEl.clientWidth = 120;

    const shrinkReplyEl = doc.createElement('div');
    shrinkReplyEl.setAttribute('data-testid', 'chief-reply');
    shrinkReplyEl.className = 'w-fit max-w-full';
    shrinkReplyEl.clientWidth = 120;

    messageEl.appendChild(messageContentEl);
    messageContentEl.appendChild(shrinkAnchorEl);
    shrinkAnchorEl.appendChild(shrinkReplyEl);
    doc.body.appendChild(messageEl);

    const tableMd = '| ColA | ColB | ColC |\n| --- | --- | --- |\n| one | two | three |';
    mountRoot(
      shrinkReplyEl,
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(MemoryRouter, {
          children: createElement(ChatMarkdown, { text: tableMd, bubbles: true }),
        }),
      }),
    );

    const scroller = shrinkReplyEl.querySelector('[data-testid="md-table"]');
    expect(scroller).not.toBeNull();
    expect(scroller?.style.widthAssignments).not.toContain('100vw');

    const table = scroller?.querySelector('table');
    expect(table).not.toBeNull();
    expect(table?.hasAttribute('data-compact')).toBe(false);
    expect(observedResizeTargets[0]).toBe(messageContentEl);

    const initialToggleCount = table?.toggleAttributeCalls.length ?? 0;
    const initialFloorWriteCount = table?.style.floorWrites.length ?? 0;

    act(() => {
      fireResize(messageContentEl);
      fireResize(table!);
      flushFrames();
    });

    expect(table?.toggleAttributeCalls.length).toBe(initialToggleCount);
    expect(table?.style.floorWrites.length).toBe(initialFloorWriteCount);

    messageContentEl.clientWidth = 300;
    act(() => {
      fireResize(messageContentEl);
      flushFrames();
    });

    expect(table?.hasAttribute('data-compact')).toBe(true);
    expect(table?.style.floorWrites.length).toBeGreaterThan(initialFloorWriteCount);
  });

  test('ImPairingRequestBanner polls at 60s, ignores /im/connections failure, and pauses while document is hidden', async () => {
    vi.useFakeTimers();
    const { doc, host, dispatchWinEvent } = installTestDom('/app');
    const qc = makeClient();
    qc.setQueryData(['instance'], {
      instance: { id: 'team-1', name: 'Team', createdAt: 0, plan: 'free', avatarStyle: null },
      singleUser: true,
    });
    let pairingCalls = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('/api/instance')) {
          return jsonResponse({
            instance: { id: 'team-1', name: 'Team', createdAt: 0, plan: 'free', avatarStyle: null },
            singleUser: true,
          });
        }
        if (url.includes('/im/pairing-requests')) {
          pairingCalls += 1;
          return jsonResponse({
            requests: [
              {
                id: 'pair-1',
                connId: 'conn-1',
                platform: 'slack',
                senderId: 'U1',
                senderName: 'Alex',
                chatKey: 'C1',
                status: 'pending',
                requestedAt: 1,
                decidedAt: null,
              },
            ],
          });
        }
        return jsonResponse({ error: 'down' }, 500);
      }),
    );

    mountRoot(
      host,
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(QueryClientProvider, {
          client: qc,
          children: createElement(ImPairingRequestBanner),
        }),
      }),
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });

    expect(pairingCalls).toBe(1);
    expect(doc.body.querySelector('[data-testid="im-pairing-request-banner"]')).not.toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(pairingCalls).toBe(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(pairingCalls).toBe(2);

    doc.visibilityState = 'hidden';
    await act(async () => {
      doc.dispatchDocEvent('visibilitychange');
      dispatchWinEvent({ type: 'visibilitychange' });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(180_000);
    });
    expect(pairingCalls).toBe(2);

    doc.visibilityState = 'visible';
    await act(async () => {
      doc.dispatchDocEvent('visibilitychange');
      dispatchWinEvent({ type: 'visibilitychange' });
    });
    expect(pairingCalls).toBe(3);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(pairingCalls).toBe(3);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(pairingCalls).toBe(4);
  });

  test('MarkdownTable preserves --md-table-floor: 10rem across 390->240 resize and block updates while overflowing, then resets when room fits', () => {
    const { doc, flushFrames, fireResize } = installTestDom('/app');
    const container = doc.createElement('div');
    container.setAttribute('data-testid', 'chief-body');
    container.className = 'w-full';
    container.clientWidth = 390;
    doc.body.appendChild(container);

    const mountPoint = doc.createElement('div');
    mountPoint.className = 'w-fit max-w-full';
    mountPoint.clientWidth = 390;
    container.appendChild(mountPoint);

    const md1 = '| ColA | ColB | ColC |\n| --- | --- | --- |\n| alpha | beta | gamma |';
    const md2 = '| ColA | ColB | ColC |\n| --- | --- | --- |\n| alpha2 | beta2 | gamma2 |';

    let currentClientWidth = 390;
    let currentScrollWidth = 560;
    const root = mountRoot(
      mountPoint,
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(MemoryRouter, {
          children: createElement(ChatMarkdown, { text: md1, bubbles: true }),
        }),
      }),
    );

    const scroller = mountPoint.querySelector('[data-testid="md-table"]');
    expect(scroller).not.toBeNull();
    Object.defineProperty(scroller!, 'clientWidth', {
      get: () => currentClientWidth,
      configurable: true,
    });
    Object.defineProperty(scroller!, 'scrollWidth', {
      get: () => currentScrollWidth,
      configurable: true,
    });

    const table = scroller?.querySelector('table');
    expect(table).not.toBeNull();

    container.clientWidth = 389;
    currentClientWidth = 389;
    act(() => {
      fireResize(container);
      flushFrames();
    });
    expect(table?.style.getPropertyValue('--md-table-floor')).toBe('10rem');

    container.clientWidth = 240;
    currentClientWidth = 240;
    act(() => {
      fireResize(container);
      flushFrames();
    });
    expect(table?.style.getPropertyValue('--md-table-floor')).toBe('10rem');
    expect(table?.hasAttribute('data-compact')).toBe(true);

    act(() => {
      root.render(
        createElement(I18nProvider, {
          initialLocale: 'zh',
          children: createElement(MemoryRouter, {
            children: createElement(ChatMarkdown, { text: md2, bubbles: true }),
          }),
        }),
      );
    });
    expect(table?.style.getPropertyValue('--md-table-floor')).toBe('10rem');

    container.clientWidth = 800;
    currentClientWidth = 800;
    currentScrollWidth = 560;
    act(() => {
      fireResize(container);
      flushFrames();
    });
    expect(table?.style.getPropertyValue('--md-table-floor')).not.toBe('10rem');
    expect(table?.style.getPropertyValue('--md-table-floor')).toContain('clamp(');
  });

  test('MarkdownTable isShrinkWrapped respects flex-row constrained-width panels and flex-col alignSelf', () => {
    const { doc } = installTestDom('/app');
    const tableMd = '| ColA | ColB | ColC |\n| --- | --- | --- |\n| one | two | three |';

    const shell = doc.createElement('div');
    shell.clientWidth = 1440;
    shell.computedStyleOverride = { display: 'flex', flexDirection: 'row' };
    doc.body.appendChild(shell);

    const fixedClassPanel = doc.createElement('div');
    fixedClassPanel.className = 'w-60 shrink-0';
    fixedClassPanel.clientWidth = 240;
    fixedClassPanel.computedStyleOverride = { display: 'block', flexGrow: '0' };
    shell.appendChild(fixedClassPanel);

    mountRoot(
      fixedClassPanel,
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(MemoryRouter, {
          children: createElement(
            'div',
            { className: 'w-fit' },
            createElement(ChatMarkdown, { text: tableMd, bubbles: true }),
          ),
        }),
      }),
    );
    const fixedTable = fixedClassPanel.querySelector('table');
    expect(fixedTable?.hasAttribute('data-compact')).toBe(true);
    expect(fixedTable?.style.getPropertyValue('--md-table-floor')).toBe('clamp(4rem, 63px, 7rem)');

    const inlineWidthPanel = doc.createElement('div');
    inlineWidthPanel.clientWidth = 240;
    inlineWidthPanel.style.width = '240px';
    inlineWidthPanel.computedStyleOverride = { display: 'block', flexGrow: '0' };
    shell.appendChild(inlineWidthPanel);

    mountRoot(
      inlineWidthPanel,
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(MemoryRouter, {
          children: createElement(
            'div',
            { className: 'w-fit' },
            createElement(ChatMarkdown, { text: tableMd, bubbles: true }),
          ),
        }),
      }),
    );
    const inlineTable = inlineWidthPanel.querySelector('table');
    expect(inlineTable?.hasAttribute('data-compact')).toBe(true);
    expect(inlineTable?.style.getPropertyValue('--md-table-floor')).toBe('clamp(4rem, 63px, 7rem)');

    const maxWPanel = doc.createElement('div');
    maxWPanel.clientWidth = 240;
    maxWPanel.computedStyleOverride = { display: 'block', flexGrow: '0', maxWidth: '240px' };
    shell.appendChild(maxWPanel);

    mountRoot(
      maxWPanel,
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(MemoryRouter, {
          children: createElement(
            'div',
            { className: 'w-fit' },
            createElement(ChatMarkdown, { text: tableMd, bubbles: true }),
          ),
        }),
      }),
    );
    const maxWTable = maxWPanel.querySelector('table');
    expect(maxWTable?.hasAttribute('data-compact')).toBe(true);
    expect(maxWTable?.style.getPropertyValue('--md-table-floor')).toBe('clamp(4rem, 63px, 7rem)');

    const colShell = doc.createElement('div');
    colShell.clientWidth = 800;
    colShell.computedStyleOverride = {
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'stretch',
    };
    doc.body.appendChild(colShell);

    const selfStartChild = doc.createElement('div');
    selfStartChild.clientWidth = 120;
    selfStartChild.computedStyleOverride = { display: 'block', alignSelf: 'flex-start' };
    colShell.appendChild(selfStartChild);

    mountRoot(
      selfStartChild,
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(MemoryRouter, {
          children: createElement(
            'div',
            { className: 'w-fit' },
            createElement(ChatMarkdown, { text: tableMd, bubbles: true }),
          ),
        }),
      }),
    );
    const selfStartTable = selfStartChild.querySelector('table');
    expect(selfStartTable?.hasAttribute('data-compact')).toBe(false);
    expect(selfStartTable?.style.getPropertyValue('--md-table-floor')).toBe('clamp(4rem, 242px, 7rem)');

    const colStartShell = doc.createElement('div');
    colStartShell.clientWidth = 800;
    colStartShell.computedStyleOverride = {
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'flex-start',
    };
    doc.body.appendChild(colStartShell);

    const selfStretchChild = doc.createElement('div');
    selfStretchChild.clientWidth = 300;
    selfStretchChild.computedStyleOverride = { display: 'block', alignSelf: 'stretch' };
    colStartShell.appendChild(selfStretchChild);

    mountRoot(
      selfStretchChild,
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(MemoryRouter, {
          children: createElement(
            'div',
            { className: 'w-fit' },
            createElement(ChatMarkdown, { text: tableMd, bubbles: true }),
          ),
        }),
      }),
    );
    const selfStretchTable = selfStretchChild.querySelector('table');
    expect(selfStretchTable?.hasAttribute('data-compact')).toBe(true);
    expect(selfStretchTable?.style.getPropertyValue('--md-table-floor')).toBe('clamp(4rem, 83px, 7rem)');
  });
});
