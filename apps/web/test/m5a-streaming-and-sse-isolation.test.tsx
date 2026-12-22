import { type ChiefThread, type ProjectRecord, todoRecordSchema } from '@cairn/shared';
import { QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import {
  act,
  createElement,
  memo,
  type ReactNode,
  StrictMode,
  useContext,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  createMemoryRouter,
  Link,
  MemoryRouter,
  Route,
  RouterProvider,
  Routes,
  UNSAFE_RouteContext,
  useLocation,
  useNavigate,
} from 'react-router';
import { VirtuosoMockContext } from 'react-virtuoso';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { activityStore } from '../src/api/activity.js';
import {
  useComputers,
  useHereMachine,
  useSchedules,
  useWarmConversationMessages,
} from '../src/api/hooks.js';
import * as hooksMod from '../src/api/hooks.js';
import {
  useChiefMemoryUsage,
  useMemories,
  useMemoryCorrections,
} from '../src/api/hooks-memory.js';
import { liveTextStore, liveThinkingStore } from '../src/api/live-thinking.js';
import { LiveDataBridge, LiveDataContext, useLiveData } from '../src/api/provider.js';
import {
  installQueryCachePersistence,
  QUERY_CACHE_STORAGE_KEY,
} from '../src/api/query-persist.js';
import { streamEventQueryEffect } from '../src/api/sse-team-events.js';
import { applyTeamStreamEvent } from '../src/api/team-stream-cache.js';
import { ChiefConversation, ChiefScrollProvider } from '../src/coordinator/chief-conversation.js';
import {
  ChiefLiveStreamContext,
  ChiefStreamRow,
  chiefStreamRowKeys,
} from '../src/coordinator/chief-message-rows.js';
import { ChiefRoot } from '../src/coordinator/chief-root.js';
import { useOptionalChiefRoot } from '../src/coordinator/chief-root-context.js';
import { CoordinatorGlyph } from '../src/coordinator/chief-status-mark.js';
import { useDesktopActivityReport } from '../src/coordinator/desktop-activity.js';
import { useChiefSurface } from '../src/coordinator/use-chief-surface.js';
import { MachineIdentityContext } from '../src/components/machine-identity-context.js';
import { MessageScroller, MessageScrollerProvider } from '../src/components/ui/message-scroller.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { type TodoGlance, TodoGlanceContext } from '../src/detail/segments.js';
import type { ChiefContent, ChiefStreamItem } from '../src/types/records.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { VirtuosoStream } from '../src/oar/virtuoso-stream.js';
import { BoardPage } from '../src/routes/board-page.js';
import { SettingsRedirect } from '../src/settings/settings-redirect.js';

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

function createStyleMap() {
  const map = new Map<string, string>();
  return {
    setProperty(key: string, value: string) {
      map.set(key, String(value));
    },
    removeProperty(key: string) {
      map.delete(key);
    },
    getPropertyValue(key: string) {
      return map.get(key) ?? '';
    },
  };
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

class DomEl {
  nodeType = 1;
  childNodes: Array<DomEl | DomText> = [];
  attributes = new Map<string, string>();
  listeners = new Map<string, Array<(event: unknown) => void>>();
  style = createStyleMap();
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
    return Object.assign(list, {
      item: (index: number) => list[index] ?? null,
    });
  }
  get lastElementChild(): DomEl | null {
    const list = this.childNodes.filter((n): n is DomEl => n instanceof DomEl);
    return list.at(-1) ?? null;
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
    this.attributes.set(key, String(value));
  }
  getAttribute(key: string) {
    return this.attributes.get(key) ?? null;
  }
  removeAttribute(key: string) {
    this.attributes.delete(key);
  }
  toggleAttribute(key: string, force?: boolean): boolean {
    const present = this.attributes.has(key);
    if (force === undefined) {
      if (present) {
        this.attributes.delete(key);
        return false;
      }
      this.attributes.set(key, '');
      return true;
    }
    if (force) {
      this.attributes.set(key, '');
      return true;
    }
    this.attributes.delete(key);
    return false;
  }
  hasAttribute(key: string) {
    return this.attributes.has(key);
  }
  getAttributeNames() {
    return [...this.attributes.keys()];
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
      right: 600,
      bottom: 600,
      width: 600,
      height: 600,
      toJSON: () => ({}),
    };
  }
  focus() {}
  scrollTo() {}
  scrollIntoView() {}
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
  addEventListener(type: string, fn: (event: unknown) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, fn: (event: unknown) => void) {
    this.listeners.set(
      type,
      (this.listeners.get(type) ?? []).filter((entry) => entry !== fn),
    );
  }
}

class DomDoc extends DomEl {
  override nodeType = 9;
  documentElement: DomEl;
  body: DomEl;
  defaultView: Record<string, unknown> | null = null;
  activeElement: DomEl | null = null;
  visibilityState: 'visible' | 'hidden' = 'visible';
  private docListeners = new Map<string, Set<(event: unknown) => void>>();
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
  override addEventListener(type: string, fn: (event: unknown) => void) {
    const set = this.docListeners.get(type) ?? new Set();
    set.add(fn);
    this.docListeners.set(type, set);
  }
  override removeEventListener(type: string, fn: (event: unknown) => void) {
    this.docListeners.get(type)?.delete(fn);
  }
  dispatchDocEvent(type: string) {
    for (const fn of [...(this.docListeners.get(type) ?? [])]) fn({ type });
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

function installTestDom(pathname = '/app') {
  const doc = new DomDoc();
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  const winListeners = new Map<string, Set<() => void>>();
  let nextFrameId = 1;
  const rafQueue = new Map<number, (ts: number) => void>();
  const storage = createMemoryStorage();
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
  const htmlIFrameClass = class HTMLIFrameElement {};
  const nodeClass = class Node {};
  const svgClass = class SVGElement {};
  const getComputedStyleStub = () => ({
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
    getPropertyValue: () => '',
  });
  const defaultResizeObserver = class {
    private cb: ResizeObserverCallback;
    constructor(cb: ResizeObserverCallback) {
      this.cb = cb;
    }
    observe(target: unknown) {
      queueMicrotask(() => {
        this.cb(
          [
            {
              target: asHtmlElement(target as DomEl),
              contentRect: {
                x: 0,
                y: 0,
                top: 0,
                left: 0,
                bottom: 600,
                right: 600,
                width: 600,
                height: 600,
                toJSON: () => ({}),
              },
              borderBoxSize: [{ blockSize: 600, inlineSize: 600 }],
              contentBoxSize: [{ blockSize: 600, inlineSize: 600 }],
              devicePixelContentBoxSize: [{ blockSize: 600, inlineSize: 600 }],
            },
          ],
          this,
        );
      });
    }
    unobserve() {}
    disconnect() {}
    takeRecords(): ResizeObserverEntry[] {
      return [];
    }
  };
  const fakeEventSource = class {
    onopen: (() => void) | null = null;
    onmessage: ((ev: MessageEvent) => void) | null = null;
    onerror: (() => void) | null = null;
    readyState = 1;
    constructor(readonly url: string) {}
    addEventListener() {}
    removeEventListener() {}
    close() {
      this.readyState = 2;
    }
  };
  const defaultMutationObserver = class {
    observe() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  };
  const defaultIntersectionObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  };
  win.HTMLElement = DomEl;
  win.Element = DomEl;
  win.Node = nodeClass;
  win.Text = DomText;
  win.HTMLIFrameElement = htmlIFrameClass;
  win.SVGElement = svgClass;
  win.getComputedStyle = getComputedStyleStub;
  win.ResizeObserver = defaultResizeObserver;
  win.MutationObserver = defaultMutationObserver;
  win.IntersectionObserver = defaultIntersectionObserver;
  win.EventSource = fakeEventSource;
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
  vi.stubGlobal('ResizeObserver', defaultResizeObserver);
  vi.stubGlobal('MutationObserver', defaultMutationObserver);
  vi.stubGlobal('IntersectionObserver', defaultIntersectionObserver);
  vi.stubGlobal('EventSource', fakeEventSource);
  vi.stubGlobal('CSS', { escape: (value: string) => value });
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
  const dispatchWinEvent = (event: { type: string }) => {
    for (const fn of [...(winListeners.get(event.type) ?? [])]) fn();
  };
  win.dispatchEvent = dispatchWinEvent;
  return { doc, host, win, storage, flushFrames, dispatchWinEvent };
}

function asHtmlElement(el: DomEl): HTMLElement {
  return el as never;
}

function mountRoot(host: DomEl, node: ReactNode): Root {
  const root = createRoot(asHtmlElement(host));
  roots.push(root);
  act(() => {
    root.render(node);
  });
  return root;
}

function makeClient(): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } });
}

afterEach(async () => {
  liveTextStore.clear('t-chief');
  liveTextStore.clear('t-wave');
  liveThinkingStore.clear('t-chief');
  activityStore.clear('t-chief');
  await act(async () => {
    while (roots.length > 0) roots.pop()?.unmount();
  });
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('M5a F20: 60fps Coordinator streaming isolation', () => {
  test('text_delta, thinking_delta, and activity phase/tool updates do not re-render useChiefSurface or historical rows', async () => {
    const { host, flushFrames } = installTestDom();
    const qc = makeClient();
    const threadId = 't-chief';
    const teamId = 'team-1';
    const thread: ChiefThread = {
      id: threadId,
      chiefId: 'c1',
      userId: 'u1',
      teamId,
      projectId: null,
      title: 'Coordinator',
      createdAt: 1_000,
      updatedAt: 2_000,
      lastTurnAt: 2_000,
      session: { runtime: 'pi', id: 'sess-1', openedAt: 1_000 },
      pendingSessionResumeAt: null,
      toolDefHashes: {},
      toolResultHashes: {},
      activeRun: {
        stepId: 'step-1',
        runId: 'run-1',
        phase: 'running',
        startedAt: 2_000,
      },
      turnRunning: true,
    } satisfies ChiefThread;
    qc.setQueryData(['chief', teamId, null], {
      chief: { id: 'c1', teamId, userId: 'u1', agent: { agentId: 'a1' }, lastTurnAt: 2_000 },
      agentActor: { id: 'a1', displayName: 'Claude', avatarUrl: null, modelId: 'claude-sonnet', provider: 'anthropic' },
      context: null,
      watches: [],
      wakes: [],
      conversationModel: null,
      outage: null,
    });
    qc.setQueryData(['chiefThreads', teamId], [thread]);
    qc.setQueryData(['projects', teamId], [] satisfies ProjectRecord[]);
    qc.setQueryData(['notifications', teamId], { unreadThreadIds: [] });
    qc.setQueryData(['session'], { id: 'u1', displayName: 'Owner', avatarUrl: null });
    qc.setQueryData(['messages', threadId, 'pages'], {
      pages: [
        {
          messages: [
            { id: 'u1', role: 'user', content: 'First question', createdAt: 1_000 },
            { id: 'a1', role: 'assistant', content: 'First answer', createdAt: 1_100 },
            { id: 'u2', role: 'user', content: 'Second question', createdAt: 2_000 },
          ],
          nextCursor: null,
        },
      ],
      pageParams: [null],
    });

    let surfaceRenders = 0;
    let historicalRenderCount = 0;
    let latestStreamLen = 0;
    const HistoricalObserver = memo(function HistoricalObserver({ text }: { text: string }) {
      historicalRenderCount += 1;
      return createElement('div', { 'data-testid': 'historical-sentinel' }, text);
    });
    const HistoryRow = memo(function HistoryRow({ item }: { item: ChiefStreamItem }) {
      return createElement(
        'div',
        null,
        createElement(HistoricalObserver, { text: 'id' in item && item.id ? item.id : item.kind }),
        createElement(ChiefStreamRow, { item }),
      );
    });

    function RootHarness() {
      const surface = useChiefSurface({ todos: [], now: 0 }, { threadId: null, onConsumed: () => {} });
      surfaceRenders += 1;
      latestStreamLen = surface.chiefData.stream?.length ?? 0;
      return createElement(
        TooltipProvider,
        null,
        createElement(
          ChiefLiveStreamContext.Provider,
          { value: { threadId: surface.chiefData.threadId ?? null, knownIds: surface.knownMessageIds ?? new Set() } },
          createElement(
            MessageScrollerProvider,
            { autoScroll: false, defaultScrollPosition: 'end' },
            createElement(
              MessageScroller,
              null,
              createElement(CoordinatorGlyph, { inChat: true }),
              (surface.chiefData.stream ?? []).map((item, i) =>
                item.kind === 'streaming'
                  ? createElement(ChiefStreamRow, { key: `stream-${i}`, item })
                  : createElement(HistoryRow, { key: `hist-${i}`, item }),
              ),
            ),
          ),
        ),
      );
    }

    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ messages: [], nextCursor: null })));
    mountRoot(
      host,
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          LiveDataContext.Provider,
          {
            value: {
              live: true,
              teamId,
              userName: 'Owner',
              user: { displayName: 'Owner', avatarUrl: null },
              instanceQuery: undefined,
            },
          },
          createElement(
            MemoryRouter,
            { initialEntries: ['/app'] },
            createElement(I18nProvider, { initialLocale: 'zh', children: createElement(RootHarness) }),
          ),
        ),
      ),
    );
    await act(async () => {
      await Promise.resolve();
      flushFrames();
      activityStore.set(threadId, { stepId: 'step-1', phase: 'thinking', at: 2_000 });
      await Promise.resolve();
      flushFrames();
    });

    expect(latestStreamLen).toBeGreaterThanOrEqual(4);
    const baselineSurfaceRenders = surfaceRenders;
    const baselineHistoricalRenders = historicalRenderCount;

    act(() => {
      liveThinkingStore.append(threadId, 'Internal thought token 1 ');
      liveThinkingStore.append(threadId, 'Internal thought token 2');
      liveTextStore.append(threadId, 'Chunk 1 ');
      flushFrames();
    });

    expect(host.querySelector('[data-testid="chief-streaming-text"]')?.textContent).toContain('Chunk 1');
    expect(surfaceRenders).toBe(baselineSurfaceRenders);
    expect(historicalRenderCount).toBe(baselineHistoricalRenders);

    for (let i = 2; i <= 12; i += 1) {
      act(() => {
        liveTextStore.append(threadId, `tok${i} `);
        flushFrames();
      });
    }

    expect(host.querySelector('[data-testid="chief-streaming-text"]')?.textContent).toContain('tok12');
    expect(surfaceRenders).toBe(baselineSurfaceRenders);
    expect(historicalRenderCount).toBe(baselineHistoricalRenders);

    act(() => {
      activityStore.set(threadId, { stepId: 'step-1', phase: 'tool', tool: 'bash', at: 2_500 });
      activityStore.set(threadId, { stepId: 'step-1', phase: 'responding', at: 2_600 });
    });

    expect(surfaceRenders).toBe(baselineSurfaceRenders);
    expect(historicalRenderCount).toBe(baselineHistoricalRenders);
  });

  test('CoordinatorGlyph subscribes directly to activityStore tool and responding phases without ChiefRoot re-render', async () => {
    const { host, flushFrames } = installTestDom();
    const qc = makeClient();
    const threadId = 't-chief';
    const teamId = 'team-1';
    qc.setQueryData(['chief', teamId, null], {
      chief: { id: 'c1', teamId, userId: 'u1', agent: { agentId: 'a1' }, lastTurnAt: 2_000 },
      agentActor: null,
      context: null,
      watches: [],
      wakes: [],
      conversationModel: null,
      outage: null,
    });
    qc.setQueryData(['chiefThreads', teamId], [
      {
        id: threadId,
        teamId,
        projectId: null,
        title: 'Coordinator',
        createdAt: 1_000,
        lastTurnAt: 2_000,
        activeRun: { stepId: 's1', runId: 'r1', phase: 'running', startedAt: 2_000 },
        turnRunning: true,
      },
    ]);
    qc.setQueryData(['projects', teamId], []);
    qc.setQueryData(['notifications', teamId], { unreadThreadIds: [] });
    qc.setQueryData(['session'], { id: 'u1', displayName: 'Owner', avatarUrl: null });
    qc.setQueryData(['messages', threadId, 'pages'], {
      pages: [{ messages: [{ id: 'u1', role: 'user', content: 'Run tests', createdAt: 1_000 }], nextCursor: null }],
      pageParams: [null],
    });

    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ messages: [], nextCursor: null })));
    let rootRenders = 0;
    function SpyGlyphPage() {
      rootRenders += 1;
      const root = useOptionalChiefRoot();
      expect(root?.surface.chiefData.threadId).toBe(threadId);
      return createElement(CoordinatorGlyph, { inChat: false });
    }

    mountRoot(
      host,
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          LiveDataContext.Provider,
          {
            value: {
              live: true,
              teamId,
              userName: 'Owner',
              user: { displayName: 'Owner', avatarUrl: null },
              instanceQuery: undefined,
            },
          },
          createElement(
            MemoryRouter,
            { initialEntries: ['/app'] },
            createElement(I18nProvider, {
              initialLocale: 'zh',
              children: createElement(ChiefRoot, {
                routes: [{ path: '/app', element: createElement(SpyGlyphPage) }],
                dialogRoutes: [],
                SettingsDialog: () => null,
              }),
            }),
          ),
        ),
      ),
    );
    await act(async () => {
      await Promise.resolve();
      flushFrames();
      activityStore.set(threadId, { stepId: 's1', phase: 'thinking', at: 2_000 });
      await Promise.resolve();
      flushFrames();
    });

    const baselineRootRenders = rootRenders;
    expect(host.querySelector('[data-chief-mark]')?.getAttribute('data-chief-mark')).toBe('think');

    act(() => {
      activityStore.set(threadId, { stepId: 's1', phase: 'tool', tool: 'bash', at: 3_000 });
    });
    expect(host.querySelector('[data-chief-mark]')?.getAttribute('data-chief-mark')).toBe('run');
    expect(rootRenders).toBe(baselineRootRenders);

    act(() => {
      activityStore.set(threadId, { stepId: 's1', phase: 'responding', at: 3_100 });
    });
    expect(host.querySelector('[data-chief-mark]')?.getAttribute('data-chief-mark')).toBe('write');
    expect(rootRenders).toBe(baselineRootRenders);
  });

  test('ChiefConversation injects synthetic streaming row on second-wave delta without per-token re-renders', async () => {
    const { host, flushFrames } = installTestDom();
    const qc = makeClient();
    const threadId = 't-wave';
    const chief: ChiefContent = {
      bound: true,
      threadTitle: 'Coordinator',
      threadId,
      running: true,
      stream: [
        { kind: 'user', id: 'u1', text: 'Analyze codebase' },
        { kind: 'robot', id: 'm1', markdown: 'First step complete.', seconds: '2s' },
      ],
    };

    vi.stubGlobal('fetch', vi.fn(async () => Response.json([])));
    let wrapperRenders = 0;
    let setKnownIds: ((next: ReadonlySet<string>) => void) | null = null;
    const Wrapper = function Wrapper() {
      wrapperRenders += 1;
      const [knownIds, setIds] = useState<ReadonlySet<string>>(() => new Set(['u1', 'm1']));
      setKnownIds = setIds;
      return createElement(
        VirtuosoMockContext.Provider,
        { value: { viewportHeight: 1200, itemHeight: 60 } },
        createElement(
          ChiefScrollProvider,
          null,
          createElement(ChiefConversation, {
            chief,
            knownMessageIds: knownIds,
            hideComposer: true,
          }),
        ),
      );
    };

    mountRoot(
      host,
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          LiveDataContext.Provider,
          {
            value: {
              live: true,
              teamId: 'team-1',
              userName: 'Owner',
              user: { displayName: 'Owner', avatarUrl: null },
              instanceQuery: undefined,
            },
          },
          createElement(
            MemoryRouter,
            { initialEntries: ['/app'] },
            createElement(I18nProvider, {
              initialLocale: 'zh',
              children: createElement(TooltipProvider, null, createElement(Wrapper)),
            }),
          ),
        ),
      ),
    );
    await act(async () => {
      await Promise.resolve();
      flushFrames();
      await Promise.resolve();
      flushFrames();
      await Promise.resolve();
      flushFrames();
    });

    expect(host.querySelector('[data-testid="chief-streaming-text"]')).toBeNull();
    const rendersBeforeDelta = wrapperRenders;

    await act(async () => {
      liveTextStore.append(threadId, 'Second wave ');
      flushFrames();
      await Promise.resolve();
      flushFrames();
      await Promise.resolve();
      flushFrames();
    });

    expect(host.querySelector('[data-testid="chief-streaming-text"]')?.textContent).toContain(
      'Second wave',
    );
    expect(wrapperRenders).toBe(rendersBeforeDelta);

    await act(async () => {
      liveTextStore.append(threadId, 'continuation');
      flushFrames();
      await Promise.resolve();
      flushFrames();
    });

    expect(host.querySelector('[data-testid="chief-streaming-text"]')?.textContent).toContain(
      'Second wave continuation',
    );
    expect(wrapperRenders).toBe(rendersBeforeDelta);

    await act(async () => {
      liveTextStore.noteSettled(threadId, 'm2');
      setKnownIds?.(new Set(['u1', 'm1', 'm2']));
      flushFrames();
      await Promise.resolve();
      flushFrames();
    });

    expect(host.querySelector('[data-testid="chief-streaming-text"]')).toBeNull();
  });
});

describe('M5a F20/W3: Route & context cascade isolation behind open Settings', () => {
  test('LiveDataBridge keeps LiveDataContext and MachineIdentityContext stable across /app/settings/:section transitions', () => {
    const { host } = installTestDom();
    const qc = makeClient();
    const teamId = 'team-1';
    qc.setQueryData(['bootstrap'], { ok: true });
    qc.setQueryData(['instance'], { instance: { id: teamId, name: 'Workspace' }, singleUser: true });
    qc.setQueryData(['session'], { id: 'u1', displayName: 'Owner', avatarUrl: null });
    qc.setQueryData(['machines', teamId], []);

    let consumerRenders = 0;
    const seenValues: unknown[] = [];
    const seenMachines: unknown[] = [];
    let navFn: ReturnType<typeof useNavigate> | null = null;

    const BridgeConsumer = memo(function BridgeConsumer() {
      consumerRenders += 1;
      const liveData = useLiveData();
      seenValues.push(liveData);
      return null;
    });

    function MachineConsumer() {
      const machines = useContext(MachineIdentityContext);
      seenMachines.push(machines);
      return null;
    }

    function NavDriver() {
      navFn = useNavigate();
      return createElement(
        'div',
        null,
        createElement(BridgeConsumer),
        createElement(MachineConsumer),
      );
    }

    mountRoot(
      host,
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          I18nProvider,
          {
            initialLocale: 'zh',
            children: createElement(
              MemoryRouter,
              { initialEntries: ['/app'] },
              createElement(
                Routes,
                null,
                createElement(
                  Route,
                  { element: createElement(LiveDataBridge) },
                  createElement(Route, { path: '*', element: createElement(NavDriver) }),
                ),
              ),
            ),
          },
        ),
      ),
    );

    const initialRenders = consumerRenders;
    const firstVal = seenValues.at(-1);
    const firstMachines = seenMachines.at(-1);

    act(() => {
      navFn?.('/app/settings/machines');
    });
    act(() => {
      navFn?.('/app/settings/skills');
    });
    act(() => {
      navFn?.('/app/settings/routing');
    });

    expect(consumerRenders).toBe(initialRenders);
    expect(seenValues.at(-1)).toBe(firstVal);
    expect(seenMachines.at(-1)).toBe(firstMachines);
  });

  test('ChiefRoot BackgroundPageHost keeps frozen location identity and 0 subtree leaf re-renders across Settings tab switches (warm & cold direct load)', async () => {
    const { host, flushFrames } = installTestDom();
    const qc = makeClient();
    const teamId = 'team-1';
    qc.setQueryData(['chief', teamId, null], {
      chief: { id: 'c1', teamId, userId: 'u1', agent: { agentId: 'a1' }, lastTurnAt: null },
      agentActor: null,
      context: null,
      watches: [],
      wakes: [],
      conversationModel: null,
      outage: null,
    });
    qc.setQueryData(['chiefThreads', teamId], []);
    qc.setQueryData(['projects', teamId], []);
    qc.setQueryData(['notifications', teamId], { unreadThreadIds: [] });
    qc.setQueryData(['session'], { id: 'u1', displayName: 'Owner', avatarUrl: null });

    let leafRenders = 0;
    const seenLocations: Array<ReturnType<typeof useLocation>> = [];
    const seenSurfaces: unknown[] = [];
    let navigateFromRoot: ReturnType<typeof useNavigate> | null = null;

    const BackgroundLeaf = memo(function BackgroundLeaf() {
      leafRenders += 1;
      const root = useOptionalChiefRoot();
      seenSurfaces.push(root?.surface);
      return createElement('div', { 'data-testid': 'spy-bg-leaf' }, 'leaf');
    });

    const SpyPage = memo(function SpyPage() {
      const loc = useLocation();
      seenLocations.push(loc);
      return createElement(BackgroundLeaf);
    });

    function SettingsSpy({ section }: { section: string }) {
      navigateFromRoot = useNavigate();
      return createElement('div', { 'data-testid': 'spy-settings' }, section);
    }

    function NavButtonHarness() {
      navigateFromRoot = useNavigate();
      return createElement(SpyPage);
    }

    mountRoot(
      host,
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          LiveDataContext.Provider,
          {
            value: {
              live: true,
              teamId,
              userName: 'Owner',
              user: { displayName: 'Owner', avatarUrl: null },
              instanceQuery: undefined,
            },
          },
          createElement(
            MemoryRouter,
            { initialEntries: ['/app'] },
            createElement(I18nProvider, {
              initialLocale: 'zh',
              children: createElement(ChiefRoot, {
                routes: [
                  { path: '/app', element: createElement(NavButtonHarness) },
                  { path: '/app/settings/:section?', element: null },
                ],
                dialogRoutes: [],
                SettingsDialog: SettingsSpy,
              }),
            }),
          ),
        ),
      ),
    );
    await act(async () => {
      await Promise.resolve();
      flushFrames();
    });

    const initialLeafRenders = leafRenders;
    const initialLocation = seenLocations[0];
    const initialSurface = seenSurfaces[0];
    expect(initialLocation?.pathname).toBe('/app');

    act(() => {
      navigateFromRoot?.('/app/settings/routing');
    });
    expect(host.querySelector('[data-testid="spy-settings"]')?.textContent).toBe('routing');
    expect(leafRenders).toBe(initialLeafRenders);

    act(() => {
      navigateFromRoot?.('/app/settings/machines');
    });
    expect(host.querySelector('[data-testid="spy-settings"]')?.textContent).toBe('machines');
    expect(leafRenders).toBe(initialLeafRenders);

    act(() => {
      navigateFromRoot?.('/app/settings/skills');
    });
    expect(host.querySelector('[data-testid="spy-settings"]')?.textContent).toBe('skills');
    expect(leafRenders).toBe(initialLeafRenders);
    expect(seenLocations.every((loc) => loc === initialLocation)).toBe(true);
    expect(seenSurfaces.every((s) => s === initialSurface)).toBe(true);

    await act(async () => {
      roots.pop()?.unmount();
    });

    leafRenders = 0;
    seenLocations.length = 0;
    seenSurfaces.length = 0;
    const coldDom = installTestDom('/app/settings/models');
    mountRoot(
      coldDom.host,
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          LiveDataContext.Provider,
          {
            value: {
              live: true,
              teamId,
              userName: 'Owner',
              user: { displayName: 'Owner', avatarUrl: null },
              instanceQuery: undefined,
            },
          },
          createElement(
            MemoryRouter,
            { initialEntries: ['/app/settings/models'] },
            createElement(I18nProvider, {
              initialLocale: 'zh',
              children: createElement(ChiefRoot, {
                routes: [
                  { path: '/app', element: createElement(NavButtonHarness) },
                  { path: '/app/settings/:section?', element: null },
                ],
                dialogRoutes: [],
                SettingsDialog: SettingsSpy,
              }),
            }),
          ),
        ),
      ),
    );
    await act(async () => {
      await Promise.resolve();
      coldDom.flushFrames();
    });

    const coldLeafRenders = leafRenders;
    const coldLoc = seenLocations[0];
    expect(coldLoc?.pathname).toBe('/app');

    act(() => {
      navigateFromRoot?.('/app/settings/machines');
    });
    act(() => {
      navigateFromRoot?.('/app/settings/skills');
    });
    expect(leafRenders).toBe(coldLeafRenders);
    expect(seenLocations.every((loc) => loc === coldLoc)).toBe(true);
  });

  test('ChiefRoot rolls back legacy settings redirects under StrictMode so cold and warm redirects keep BoardPage mounted under inert', async () => {
    const { host, flushFrames } = installTestDom('/app/resources/machines');
    const qc = makeClient();
    const teamId = 'team-1';
    qc.setQueryData(['chief', teamId, null], {
      chief: { id: 'c1', teamId, userId: 'u1', agent: { agentId: 'a1' }, lastTurnAt: null },
      agentActor: null,
      context: null,
      watches: [],
      wakes: [],
      conversationModel: null,
      outage: null,
    });
    qc.setQueryData(['chiefThreads', teamId], []);
    qc.setQueryData(['projects', teamId], []);
    qc.setQueryData(['notifications', teamId], { unreadThreadIds: [] });
    qc.setQueryData(['session'], { id: 'u1', displayName: 'Owner', avatarUrl: null });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ messages: [], nextCursor: null })));

    let leafRenders = 0;
    const seenLocations: Array<ReturnType<typeof useLocation>> = [];
    let navigateFn: ReturnType<typeof useNavigate> | null = null;

    const BoardLeaf = memo(function BoardLeaf() {
      leafRenders += 1;
      return createElement('div', { 'data-testid': 'spy-board-page' }, 'board');
    });

    const SpyBoard = memo(function SpyBoard() {
      navigateFn = useNavigate();
      seenLocations.push(useLocation());
      return createElement(BoardLeaf);
    });

    function SettingsSpy({ section }: { section: string }) {
      navigateFn = useNavigate();
      return createElement('div', { 'data-testid': 'spy-settings' }, section);
    }

    const routes = [
      { path: '/app', element: createElement(SpyBoard) },
      { path: '/app/resources/machines', element: createElement(SettingsRedirect, { section: 'machines' }) },
      { path: '/app/account', element: createElement(SettingsRedirect, { section: 'account' }) },
      { path: '/app/settings/:section?', element: null },
    ];

    for (const legacyUrl of [
      '/app/resources/machines?scenario=providers-fleet',
      '/app/account?scenario=providers-fleet',
    ]) {
      leafRenders = 0;
      seenLocations.length = 0;
      const coldHost = installTestDom(legacyUrl.split('?')[0] ?? '/app').host;
      mountRoot(
        coldHost,
        createElement(
          StrictMode,
          null,
          createElement(
            QueryClientProvider,
            { client: qc },
            createElement(
              LiveDataContext.Provider,
              {
                value: {
                  live: true,
                  teamId,
                  userName: 'Owner',
                  user: { displayName: 'Owner', avatarUrl: null },
                  instanceQuery: undefined,
                },
              },
              createElement(
                MemoryRouter,
                { initialEntries: [legacyUrl] },
                createElement(I18nProvider, {
                  initialLocale: 'zh',
                  children: createElement(ChiefRoot, {
                    routes,
                    dialogRoutes: [],
                    SettingsDialog: SettingsSpy,
                  }),
                }),
              ),
            ),
          ),
        ),
      );
      await act(async () => {
        await Promise.resolve();
        flushFrames();
        await Promise.resolve();
        flushFrames();
      });

      const boardEl = coldHost.querySelector('[data-testid="spy-board-page"]');
      expect(boardEl).not.toBeNull();
      const inertContainer = boardEl?.parentElement;
      expect(inertContainer?.inert === true || inertContainer?.hasAttribute('inert') === true).toBe(true);
      const expectedSection = legacyUrl.includes('account') ? 'account' : 'machines';
      expect(coldHost.querySelector('[data-testid="spy-settings"]')?.textContent).toBe(expectedSection);
      expect(seenLocations[0]?.pathname).toBe('/app');
      expect(seenLocations[0]?.search).toBe('?scenario=providers-fleet');

      const rendersAtOpen = leafRenders;
      const locAtOpen = seenLocations[0];
      act(() => {
        navigateFn?.('/app/settings/routing?scenario=providers-fleet');
      });
      act(() => {
        navigateFn?.('/app/settings/skills?scenario=providers-fleet');
      });
      expect(leafRenders).toBe(rendersAtOpen);
      expect(seenLocations.every((loc) => loc === locAtOpen)).toBe(true);

      await act(async () => {
        roots.pop()?.unmount();
      });
    }

    leafRenders = 0;
    seenLocations.length = 0;
    installTestDom('/app');
    mountRoot(
      host,
      createElement(
        StrictMode,
        null,
        createElement(
          QueryClientProvider,
          { client: qc },
          createElement(
            LiveDataContext.Provider,
            {
              value: {
                live: true,
                teamId,
                userName: 'Owner',
                user: { displayName: 'Owner', avatarUrl: null },
                instanceQuery: undefined,
              },
            },
            createElement(
              MemoryRouter,
              { initialEntries: ['/app?scenario=providers-fleet&pane=memory'] },
              createElement(I18nProvider, {
                initialLocale: 'zh',
                children: createElement(ChiefRoot, {
                  routes,
                  dialogRoutes: [],
                  SettingsDialog: SettingsSpy,
                }),
              }),
            ),
          ),
        ),
      ),
    );
    await act(async () => {
      await Promise.resolve();
      flushFrames();
    });

    const boardBefore = host.querySelector('[data-testid="spy-board-page"]');
    const initialLoc = seenLocations[0];
    const initialRenders = leafRenders;
    expect(boardBefore).not.toBeNull();
    expect(initialLoc?.pathname).toBe('/app');
    expect(initialLoc?.search).toBe('?scenario=providers-fleet&pane=memory');

    await act(async () => {
      navigateFn?.('/app/resources/machines?scenario=providers-fleet');
      await Promise.resolve();
      flushFrames();
    });

    expect(host.querySelector('[data-testid="spy-settings"]')?.textContent).toBe('machines');
    const boardAfter = host.querySelector('[data-testid="spy-board-page"]');
    expect(boardAfter).not.toBeNull();
    const warmInertContainer = boardAfter?.parentElement;
    expect(warmInertContainer?.inert === true || warmInertContainer?.hasAttribute('inert') === true).toBe(true);
    expect(seenLocations.every((loc) => loc === initialLoc)).toBe(true);
    const rendersAfterRedirect = leafRenders;
    expect(rendersAfterRedirect).toBeGreaterThanOrEqual(initialRenders);

    act(() => {
      navigateFn?.('/app/settings/routing?scenario=providers-fleet');
    });
    expect(host.querySelector('[data-testid="spy-settings"]')?.textContent).toBe('routing');
    expect(leafRenders).toBe(rendersAfterRedirect);
    expect(seenLocations.every((loc) => loc === initialLoc)).toBe(true);
  });

  test('desktop-activity.ts coalesces MutationObserver bursts via requestAnimationFrame', () => {
    const { doc, host, win, flushFrames } = installTestDom();
    const reportSpy = vi.fn();
    const desktopBridge = { activity: { report: reportSpy } };
    win.cairnDesktop = desktopBridge;
    vi.stubGlobal('cairnDesktop', desktopBridge);
    let observerCallback: MutationCallback | null = null;
    vi.stubGlobal(
      'MutationObserver',
      class {
        constructor(cb: MutationCallback) {
          observerCallback = cb;
        }
        observe() {}
        disconnect() {}
      },
    );

    const qc = makeClient();
    qc.setQueryData(['chiefThreads', 'team-1'], []);
    function ActivityHarness() {
      useDesktopActivityReport();
      return null;
    }

    mountRoot(
      host,
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          LiveDataContext.Provider,
          {
            value: {
              live: true,
              teamId: 'team-1',
              userName: 'Owner',
              user: { displayName: 'Owner', avatarUrl: null },
              instanceQuery: undefined,
            },
          },
          createElement(ActivityHarness),
        ),
      ),
    );

    reportSpy.mockClear();
    const dialog = doc.createElement('div');
    dialog.setAttribute('role', 'dialog');
    doc.body.appendChild(dialog);

    act(() => {
      observerCallback?.([], {} as MutationObserver);
      observerCallback?.([], {} as MutationObserver);
      observerCallback?.([], {} as MutationObserver);
    });
    expect(reportSpy).not.toHaveBeenCalled();

    act(() => {
      flushFrames();
    });
    expect(reportSpy).toHaveBeenCalledTimes(1);
    expect(reportSpy).toHaveBeenCalledWith(expect.objectContaining({ dialogOpen: true }));
  });
});

describe('M5a Contract #1: Narrow machine_presence SSE facets', () => {
  const team = 't1';
  const keys = {
    machines: ['machines', team],
    computers: ['computers', team, 1],
    serverAccounts: ['server-accounts', team],
    modelSources: ['model-sources', team],
    modelRouting: ['model-routing', team],
    chief: ['chief', team, null],
    chiefThreads: ['chiefThreads', team],
  } as const;

  test.each([
    ['strain only', ['strain'], ['machines']],
    ['tools only', ['tools'], ['machines']],
    ['unknown future facet', ['future_facet'], ['machines']],
    ['desktop', ['desktop'], ['machines', 'computers']],
    ['accounts', ['accounts'], ['machines', 'serverAccounts', 'modelSources', 'modelRouting']],
    ['runtimes', ['runtimes'], ['machines', 'serverAccounts', 'modelSources', 'modelRouting']],
    [
      'online',
      ['online'],
      ['machines', 'computers', 'serverAccounts', 'modelSources', 'modelRouting', 'chief', 'chiefThreads'],
    ],
    [
      'omitted facets (legacy)',
      undefined,
      ['machines', 'computers', 'serverAccounts', 'modelSources', 'modelRouting', 'chief', 'chiefThreads'],
    ],
    [
      'empty facets array',
      [],
      ['machines', 'computers', 'serverAccounts', 'modelSources', 'modelRouting', 'chief', 'chiefThreads'],
    ],
  ] as const)(
    'streamEventQueryEffect routes machine_presence facets: %s',
    (_label, facets, expectedCancel) => {
      const event = {
        type: 'machine_presence' as const,
        teamId: team,
        ...(facets !== undefined ? { facets } : {}),
      };
      const expectedSet: ReadonlySet<string> = new Set(expectedCancel);
      for (const [name, key] of Object.entries(keys)) {
        const expected = expectedSet.has(name) ? 'cancel' : 'ignore';
        expect(streamEventQueryEffect(event, key), `${name}`).toBe(expected);
      }
    },
  );

  test('applyTeamStreamEvent forwards facets on machine_presence and never cancels chief on strain/accounts', async () => {
    vi.useFakeTimers();
    const qc = makeClient();
    const reads: string[] = [];
    const cleanups: Array<() => void> = [];
    for (const [name, queryKey] of Object.entries(keys)) {
      qc.setQueryData(queryKey, []);
      const observer = new QueryObserver(qc, {
        queryKey,
        queryFn: () => {
          reads.push(name);
          return Promise.resolve([]);
        },
      });
      cleanups.push(observer.subscribe(() => {}));
    }
    reads.length = 0;

    applyTeamStreamEvent(qc, team, {
      type: 'machine_presence',
      machineId: 'm1',
      online: true,
      facets: ['strain'],
    });
    await vi.advanceTimersByTimeAsync(200);
    expect([...new Set(reads)]).toEqual(['machines']);

    reads.length = 0;
    applyTeamStreamEvent(qc, team, {
      type: 'machine_presence',
      machineId: 'm1',
      online: true,
      facets: ['accounts'],
    });
    await vi.advanceTimersByTimeAsync(200);
    expect([...new Set(reads)].sort()).toEqual([
      'machines',
      'modelRouting',
      'modelSources',
      'serverAccounts',
    ]);
    expect(reads).not.toContain('chief');
    expect(reads).not.toContain('chiefThreads');

    for (const stop of cleanups) stop();
  });
});

describe('M5a F22: query-persist idle throttle & dirty tracking', () => {
  test('saves first after 2500ms + requestIdleCallback, then once a minute, skips clean visibilitychange, and flushes dirty synchronously on pagehide', () => {
    vi.useFakeTimers();
    const { doc, win, storage, dispatchWinEvent } = installTestDom();
    const idleQueue: Array<() => void> = [];
    const cancelIdle = vi.fn();
    win.requestIdleCallback = vi.fn((cb: () => void) => {
      idleQueue.push(cb);
      return idleQueue.length;
    });
    win.cancelIdleCallback = cancelIdle;
    const setItemSpy = vi.spyOn(storage, 'setItem');

    const qc = makeClient();
    const stop = installQueryCachePersistence(qc, { buster: 'v1', storage });

    qc.setQueryData(['todos', 't1'], [{ id: 'todo-1' }]);
    vi.advanceTimersByTime(2_499);
    expect(storage.getItem(QUERY_CACHE_STORAGE_KEY)).toBeNull();
    expect(idleQueue).toHaveLength(0);

    vi.advanceTimersByTime(1);
    expect(idleQueue).toHaveLength(1);
    expect(storage.getItem(QUERY_CACHE_STORAGE_KEY)).toBeNull();

    idleQueue[0]?.();
    expect(storage.getItem(QUERY_CACHE_STORAGE_KEY)).toContain('todo-1');
    expect(setItemSpy).toHaveBeenCalledTimes(1);

    doc.visibilityState = 'hidden';
    doc.dispatchDocEvent('visibilitychange');
    expect(setItemSpy).toHaveBeenCalledTimes(1);

    qc.setQueryData(['todos', 't1'], [{ id: 'todo-2' }]);
    dispatchWinEvent({ type: 'pagehide' });
    expect(storage.getItem(QUERY_CACHE_STORAGE_KEY)).toContain('todo-2');
    expect(setItemSpy).toHaveBeenCalledTimes(2);

    qc.setQueryData(['todos', 't1'], [{ id: 'todo-3' }]);
    vi.advanceTimersByTime(59_999);
    expect(idleQueue).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(idleQueue).toHaveLength(2);
    stop();
    expect(cancelIdle).toHaveBeenCalledWith(2);
  });

  test('writes synchronously without timers or idle callback when throttleMs is 0', () => {
    vi.useFakeTimers();
    const { win, storage } = installTestDom();
    const idleSpy = vi.fn();
    win.requestIdleCallback = idleSpy;
    const qc = makeClient();
    const stop = installQueryCachePersistence(qc, { buster: 'v1', storage, throttleMs: 0 });
    qc.setQueryData(['todos', 't1'], [{ id: 'sync-todo' }]);
    expect(storage.getItem(QUERY_CACHE_STORAGE_KEY)).toContain('sync-todo');
    expect(idleSpy).not.toHaveBeenCalled();
    stop();
  });
});

describe('M5a F22: VirtuosoStream 20->21 continuity & hooks optimizations', () => {
  test('VirtuosoStream preserves m20 DOM node across 20->21 without re-observing ResizeObserver', async () => {
    const { host, win, flushFrames } = installTestDom();
    const observeCalls: unknown[] = [];
    const disconnectCalls: number[] = [];
    const ResizeObserverStub = class {
      private cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
      }
      observe(target: unknown) {
        observeCalls.push(target);
        queueMicrotask(() => {
          this.cb(
            [
              {
                target: asHtmlElement(target as DomEl),
                contentRect: {
                  x: 0,
                  y: 0,
                  top: 0,
                  left: 0,
                  bottom: 600,
                  right: 600,
                  width: 600,
                  height: 600,
                  toJSON: () => ({}),
                },
                borderBoxSize: [{ blockSize: 600, inlineSize: 600 }],
                contentBoxSize: [{ blockSize: 600, inlineSize: 600 }],
                devicePixelContentBoxSize: [{ blockSize: 600, inlineSize: 600 }],
              },
            ],
            this,
          );
        });
      }
      unobserve() {}
      disconnect() {
        disconnectCalls.push(1);
      }
      takeRecords(): ResizeObserverEntry[] {
        return [];
      }
    };
    win.ResizeObserver = ResizeObserverStub;
    vi.stubGlobal('ResizeObserver', ResizeObserverStub);

    const makeKeys = (count: number) => Array.from({ length: count }, (_, i) => `m${i + 1}`);
    let updateKeys: ((next: string[]) => void) | null = null;

    function StreamHarness() {
      const [keys, setKeys] = useState(() => makeKeys(20));
      const [scrollEl, setScrollEl] = useState<HTMLElement | null>(null);
      updateKeys = setKeys;
      return createElement(
        VirtuosoMockContext.Provider,
        { value: { viewportHeight: 1200, itemHeight: 40 } },
        createElement(
          'div',
          { ref: setScrollEl as never },
          createElement(VirtuosoStream, {
            cacheKey: 'chief-main',
            keys,
            scrollParent: scrollEl,
            listTestId: 'chief-virtual-rows',
            renderRow: (index) =>
              createElement('div', { 'data-message-id': keys[index] }, keys[index]),
          }),
        ),
      );
    }

    mountRoot(host, createElement(StreamHarness));
    await act(async () => {
      await Promise.resolve();
      flushFrames();
      await Promise.resolve();
      flushFrames();
    });

    const node20Before = host.querySelector('[data-message-id="m20"]');
    expect(node20Before).not.toBeNull();
    const disconnectCountAt20 = disconnectCalls.length;

    await act(async () => {
      updateKeys?.(makeKeys(21));
      await Promise.resolve();
      flushFrames();
    });

    const node20After = host.querySelector('[data-message-id="m20"]');
    expect(node20After).toBe(node20Before);
    expect(host.querySelector('[data-message-id="m21"]')).not.toBeNull();
    expect(host.querySelectorAll('[data-message-id]')).toHaveLength(21);
    expect(host.querySelectorAll('[data-item-index]')).toHaveLength(0);
    expect(disconnectCalls.length).toBe(disconnectCountAt20);
  });

  test('VirtuosoStream keeps 5-row short streams flat (all mounted) and switches to Virtuoso on cacheKey with >= 21 initial rows', async () => {
    const { host, flushFrames } = installTestDom();
    const makeKeys = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, i) => `${prefix}${i + 1}`);
    let setState: ((next: { cacheKey: string; keys: string[] }) => void) | null = null;

    function LatchHarness() {
      const [state, updateState] = useState(() => ({
        cacheKey: 'short-stream',
        keys: makeKeys('s', 5),
      }));
      const [scrollEl, setScrollEl] = useState<HTMLElement | null>(null);
      setState = updateState;
      return createElement(
        VirtuosoMockContext.Provider,
        { value: { viewportHeight: 160, itemHeight: 40 } },
        createElement(
          'div',
          { ref: setScrollEl as never },
          createElement(VirtuosoStream, {
            cacheKey: state.cacheKey,
            keys: state.keys,
            scrollParent: scrollEl,
            listTestId: 'chief-virtual-rows',
            renderRow: (index) =>
              createElement(
                'div',
                { 'data-message-id': state.keys[index] },
                state.keys[index],
              ),
          }),
        ),
      );
    }

    mountRoot(host, createElement(LatchHarness));
    await act(async () => {
      await Promise.resolve();
      flushFrames();
      await Promise.resolve();
      flushFrames();
    });

    expect(host.querySelector('[data-testid="chief-virtual-rows"]')).not.toBeNull();
    expect(host.querySelectorAll('[data-message-id]')).toHaveLength(5);
    expect(host.querySelectorAll('[data-item-index]')).toHaveLength(0);

    await act(async () => {
      setState?.({ cacheKey: 'long-stream', keys: makeKeys('l', 25) });
      await Promise.resolve();
      flushFrames();
      await Promise.resolve();
      flushFrames();
    });

    expect(host.querySelector('[data-testid="chief-virtual-rows"]')).not.toBeNull();
    const virtualItems = host.querySelectorAll('[data-item-index]');
    expect(virtualItems.length).toBeGreaterThan(0);
    expect(virtualItems.length).toBeLessThan(25);
  });

  test('hooks.ts removes useWebRtcConfig, defers top-3 useWarmConversationMessages to idle, and sets staleTime >= 30s', () => {
    expect('useWebRtcConfig' in hooksMod).toBe(false);

    const { host, win } = installTestDom();
    const idleCallbacks: Array<() => void> = [];
    win.requestIdleCallback = vi.fn((cb: () => void) => {
      idleCallbacks.push(cb);
      return idleCallbacks.length;
    });
    win.cancelIdleCallback = vi.fn();

    const fetchedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : String(input);
        fetchedUrls.push(url);
        if (url.endsWith('/computers')) return Response.json({ computers: [] });
        if (url.endsWith('/machines/here')) return Response.json({ machineId: null });
        if (url.endsWith('/memories')) return Response.json([]);
        if (url.endsWith('/memory-corrections')) return Response.json([]);
        if (url.endsWith('/memory-usage')) return Response.json({});
        if (url.endsWith('/schedules')) return Response.json([]);
        return Response.json({ messages: [], nextCursor: null });
      }),
    );

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    function HooksProbe() {
      useWarmConversationMessages(['t1', 't2', 't3', 't4', 't5', 't6'], null);
      useSchedules(true);
      useComputers('team-1', true, false);
      useHereMachine('team-1', true, false);
      useMemories('team-1', true);
      useMemoryCorrections('team-1', true);
      useChiefMemoryUsage('team-1', true);
      return null;
    }

    mountRoot(
      host,
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          LiveDataContext.Provider,
          {
            value: {
              live: true,
              teamId: 'team-1',
              userName: 'Owner',
              user: { displayName: 'Owner', avatarUrl: null },
              instanceQuery: undefined,
            },
          },
          createElement(HooksProbe),
        ),
      ),
    );

    expect(fetchedUrls.filter((u) => u.includes('/messages'))).toHaveLength(0);
    expect(idleCallbacks).toHaveLength(1);

    act(() => {
      idleCallbacks[0]?.();
    });

    const warmed = fetchedUrls.filter((u) => u.includes('/messages'));
    expect(warmed).toEqual([
      '/api/conversations/t1/messages',
      '/api/conversations/t2/messages',
      '/api/conversations/t3/messages',
    ]);

    const cache = qc.getQueryCache();
    expect(cache.find({ queryKey: ['schedules'] })?.observers[0]?.options.staleTime).toBeGreaterThanOrEqual(30_000);
    expect(cache.find({ queryKey: ['computers'], exact: false })?.observers[0]?.options.staleTime).toBeGreaterThanOrEqual(30_000);
    expect(cache.find({ queryKey: ['machine-here'], exact: false })?.observers[0]?.options.staleTime).toBeGreaterThanOrEqual(30_000);
    expect(cache.find({ queryKey: ['memories', 'team-1'] })?.observers[0]?.options.staleTime).toBeGreaterThanOrEqual(30_000);
    expect(cache.find({ queryKey: ['memory-corrections', 'team-1'] })?.observers[0]?.options.staleTime).toBeGreaterThanOrEqual(30_000);
    expect(cache.find({ queryKey: ['chief-memory-usage', 'team-1'] })?.observers[0]?.options.staleTime).toBeGreaterThanOrEqual(30_000);
  });

  test('ChiefRoot freezes UNSAFE_RouteContext under createMemoryRouter so background RouteContext identity stays frozen and subtree leaves render 0 times across Settings tab switches', async () => {
    const { host, flushFrames } = installTestDom('/app');
    const qc = makeClient();
    const teamId = 'team-1';
    qc.setQueryData(['chief', teamId, null], {
      chief: { id: 'c1', teamId, userId: 'u1', agent: { agentId: 'a1' }, lastTurnAt: null },
      agentActor: null,
      context: null,
      watches: [],
      wakes: [],
      conversationModel: null,
      outage: null,
    });
    qc.setQueryData(['chiefThreads', teamId], []);
    qc.setQueryData(['projects', teamId], []);
    qc.setQueryData(['notifications', teamId], { unreadThreadIds: [] });
    qc.setQueryData(['session'], { id: 'u1', displayName: 'Owner', avatarUrl: null });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ messages: [], nextCursor: null })));

    let backgroundLeafRenders = 0;
    const seenRouteCtxs: unknown[] = [];

    const BackgroundLeaf = memo(function BackgroundLeaf() {
      backgroundLeafRenders += 1;
      return createElement('span', { 'data-testid': 'bg-leaf' }, 'leaf');
    });

    const LinkLeaf = memo(function LinkLeaf() {
      seenRouteCtxs.push(useContext(UNSAFE_RouteContext));
      return createElement(
        'div',
        null,
        createElement(Link, { to: '/app' }, 'home'),
        createElement(BackgroundLeaf),
      );
    });

    const pageRoutes = [{ path: '/app', element: createElement(LinkLeaf) }];
    function SettingsSpy({ section }: { section: string }) {
      return createElement('div', { 'data-testid': 'spy-settings' }, section);
    }

    const router = createMemoryRouter(
      [
        {
          path: '*',
          element: createElement(ChiefRoot, {
            routes: pageRoutes,
            dialogRoutes: [],
            SettingsDialog: SettingsSpy,
          }),
          children: [{ path: '*', element: null }],
        },
      ],
      { initialEntries: ['/app'] },
    );

    mountRoot(
      host,
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          LiveDataContext.Provider,
          {
            value: {
              live: true,
              teamId,
              userName: 'Owner',
              user: { displayName: 'Owner', avatarUrl: null },
              instanceQuery: undefined,
            },
          },
          createElement(
            I18nProvider,
            { initialLocale: 'zh', children: createElement(RouterProvider, { router }) },
          ),
        ),
      ),
    );
    await act(async () => {
      await Promise.resolve();
      flushFrames();
    });

    expect(backgroundLeafRenders).toBeGreaterThanOrEqual(1);

    await act(async () => {
      await router.navigate('/app/settings/account');
    });
    const rendersAtOpen = backgroundLeafRenders;
    const routeCtxAtOpen = seenRouteCtxs[seenRouteCtxs.length - 1];

    await act(async () => {
      await router.navigate('/app/settings/machines');
    });
    await act(async () => {
      await router.navigate('/app/settings/skills');
    });
    await act(async () => {
      await router.navigate('/app/settings/mcp');
    });

    expect(backgroundLeafRenders).toBe(rendersAtOpen);
    expect(host.querySelector('[data-testid="spy-settings"]')?.textContent).toBe('mcp');
    expect(seenRouteCtxs.every((ctx) => ctx === routeCtxAtOpen)).toBe(true);
  });

  test('VirtuosoStream deduplicates mount ResizeObserver on (list, scrollParent) without disconnecting on initial mount', async () => {
    const { host, win, flushFrames } = installTestDom('/app');
    let scrollParentNode: HTMLDivElement | null = null;
    const observers: Array<{
      targets: Element[];
      disconnected: boolean;
    }> = [];
    class CountingResizeObserver {
      private record = { targets: [] as Element[], disconnected: false };
      constructor() {
        observers.push(this.record);
      }
      observe(target: Element) {
        this.record.targets.push(target);
      }
      disconnect() {
        this.record.disconnected = true;
      }
      unobserve() {}
    }
    Object.defineProperty(win, 'ResizeObserver', {
      value: CountingResizeObserver,
      configurable: true,
    });
    Object.defineProperty(globalThis, 'ResizeObserver', {
      value: CountingResizeObserver,
      configurable: true,
    });

    const keys = Array.from({ length: 24 }, (_, idx) => `row-${idx + 1}`);
    let bumpRender: (() => void) | null = null;

    function VirtualHarness() {
      const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
      const [tick, setTick] = useState(0);
      bumpRender = () => setTick((t) => t + 1);
      const refCb = useRef((node: HTMLDivElement | null) => {
        if (node !== null) {
          scrollParentNode = node;
          Object.defineProperty(node, 'clientHeight', { value: 400, configurable: true });
          Object.defineProperty(node, 'scrollHeight', { value: 1200, configurable: true });
        }
        setScrollEl(node);
      });
      return createElement(
        VirtuosoMockContext.Provider,
        { value: { viewportHeight: 400, itemHeight: 40 } },
        createElement(
          'div',
          { ref: refCb.current, 'data-tick': tick },
          createElement(VirtuosoStream, {
            cacheKey: 'dedup-test',
            keys,
            scrollParent: scrollEl,
            initialScroll: 'bottom',
            followOutput: true,
            listTestId: 'chief-virtual-rows',
            renderRow: (idx: number) => createElement('div', { 'data-row': keys[idx] }, keys[idx]),
          }),
        ),
      );
    }

    mountRoot(host, createElement(VirtualHarness));

    await act(async () => {
      flushFrames();
      flushFrames();
      flushFrames();
    });

    const streamObserversAtMount = observers.filter(
      (o) =>
        scrollParentNode !== null &&
        o.targets.includes(scrollParentNode) &&
        o.targets.some((t) => t.getAttribute('data-testid') === 'chief-virtual-rows'),
    );
    expect(streamObserversAtMount).toHaveLength(1);
    expect(streamObserversAtMount[0]?.disconnected).toBe(false);

    const totalObserversAtMount = observers.length;
    await act(async () => {
      bumpRender?.();
      flushFrames();
    });

    expect(observers.length).toBe(totalObserversAtMount);
    expect(streamObserversAtMount[0]?.disconnected).toBe(false);
  });

  test('VirtuosoStream snaps scrollTop synchronously inside ResizeObserver and syncs scroller min-height on layout without recreating observer across keys.length changes', async () => {
    const { host, win, flushFrames } = installTestDom('/app');
    const scrollParentHolder: { el: HTMLDivElement | null } = { el: null };
    const capturedScrollListeners: Array<{ fn: (event: Event) => void; capture: boolean }> = [];
    let currentScrollHeight = 960;
    const observers: Array<{
      cb: ResizeObserverCallback;
      observer: ResizeObserver;
      targets: Element[];
      disconnected: boolean;
    }> = [];
    class ControllableResizeObserver {
      private record: {
        cb: ResizeObserverCallback;
        observer: ResizeObserver;
        targets: Element[];
        disconnected: boolean;
      };
      constructor(cb: ResizeObserverCallback) {
        this.record = { cb, observer: this, targets: [], disconnected: false };
        observers.push(this.record);
      }
      observe(target: Element) {
        this.record.targets.push(target);
      }
      disconnect() {
        this.record.disconnected = true;
      }
      unobserve() {}
      takeRecords(): ResizeObserverEntry[] {
        return [];
      }
    }
    Object.defineProperty(win, 'ResizeObserver', {
      value: ControllableResizeObserver,
      configurable: true,
    });
    Object.defineProperty(globalThis, 'ResizeObserver', {
      value: ControllableResizeObserver,
      configurable: true,
    });

    const makeKeys = (count: number) => Array.from({ length: count }, (_, i) => `k-${i + 1}`);
    let updateKeys: ((next: string[]) => void) | null = null;

    function SyncSnapHarness() {
      const [keys, setKeys] = useState(() => makeKeys(24));
      const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
      updateKeys = setKeys;
      const refCb = useRef((node: HTMLDivElement | null) => {
        if (node !== null) {
          scrollParentHolder.el = node;
          Object.defineProperty(node, 'clientHeight', { value: 400, configurable: true });
          Object.defineProperty(node, 'offsetHeight', { value: 400, configurable: true });
          Object.defineProperty(node, 'getBoundingClientRect', {
            value: () => ({
              x: 0,
              y: 0,
              top: 0,
              left: 0,
              right: 600,
              bottom: 400,
              width: 600,
              height: 400,
              toJSON: () => ({}),
            }),
            configurable: true,
          });
          Object.defineProperty(node, 'scrollHeight', {
            get: () => currentScrollHeight,
            configurable: true,
          });
          const origAdd = node.addEventListener.bind(node);
          node.addEventListener = (
            type: string,
            listener: EventListenerOrEventListenerObject,
            options?: boolean | AddEventListenerOptions,
          ) => {
            if (type === 'scroll' && typeof listener === 'function') {
              const capture =
                options === true ||
                (typeof options === 'object' && options !== null && options.capture === true);
              capturedScrollListeners.push({ fn: listener, capture });
            }
            origAdd(type, listener, options);
          };
          Object.defineProperty(node, 'scrollTo', {
            value: (options?: ScrollToOptions | number, y?: number) => {
              const top = typeof options === 'number' ? (y ?? 0) : (options?.top ?? 0);
              node.scrollTop = top;
              const ev = new Event('scroll');
              Object.defineProperty(ev, 'target', { value: node });
              for (const entry of capturedScrollListeners) {
                if (entry.capture) entry.fn(ev);
              }
              for (const entry of capturedScrollListeners) {
                if (!entry.capture) entry.fn(ev);
              }
            },
            configurable: true,
          });
        }
        setScrollEl(node);
      });
      return createElement(
        VirtuosoMockContext.Provider,
        { value: { viewportHeight: 400, itemHeight: 40 } },
        createElement(
          'div',
          { ref: refCb.current },
          createElement(VirtuosoStream, {
            cacheKey: 'sync-snap',
            keys,
            scrollParent: scrollEl,
            initialScroll: 'bottom',
            followOutput: true,
            listTestId: 'chief-virtual-rows',
            renderRow: (idx: number) => createElement('div', { 'data-row': keys[idx] }, keys[idx]),
          }),
        ),
      );
    }

    mountRoot(host, createElement(SyncSnapHarness));

    await act(async () => {
      for (let i = 0; i < 6; i += 1) flushFrames();
    });

    const scrollParentNode = scrollParentHolder.el;
    expect(scrollParentNode).not.toBeNull();
    const streamObserver = observers.find(
      (o) =>
        scrollParentNode !== null &&
        o.targets.includes(scrollParentNode) &&
        o.targets.some((t) => t.getAttribute('data-testid') === 'chief-virtual-rows'),
    );
    expect(streamObserver).toBeDefined();
    expect(streamObserver?.disconnected).toBe(false);
    expect(scrollParentNode?.scrollTop).toBe(560);

    currentScrollHeight = 1040;
    streamObserver?.cb([], streamObserver.observer);
    expect(scrollParentNode?.scrollTop).toBe(640);

    const listEl = host.querySelector('[data-testid="chief-virtual-rows"]');
    const scrollerEl = host.querySelector('[data-virtuoso-scroller]');
    expect(listEl).not.toBeNull();
    expect(scrollerEl).not.toBeNull();
    if (scrollerEl !== null) {
      expect(Reflect.get(scrollerEl.style, 'height')).toBe('1536px');
    }

    let listHeight = 1623;
    if (listEl !== null) {
      Object.defineProperty(listEl, 'getBoundingClientRect', {
        value: () => ({
          x: 0,
          y: 0,
          top: 0,
          left: 0,
          right: 600,
          bottom: listHeight,
          width: 600,
          height: listHeight,
          toJSON: () => ({}),
        }),
        configurable: true,
      });
    }

    const totalObserversBeforeAppend = observers.length;
    currentScrollHeight = 1687;
    await act(async () => {
      updateKeys?.(makeKeys(25));
    });

    expect(scrollerEl?.style.getPropertyValue('min-height')).toBe('1623px');
    expect(scrollParentNode?.scrollTop).toBe(1287);
    expect(streamObserver?.disconnected).toBe(false);
    expect(observers.length).toBe(totalObserversBeforeAppend);

    listHeight = 1600;
    currentScrollHeight = 1664;
    await act(async () => {
      updateKeys?.(makeKeys(26));
    });

    expect(scrollerEl?.style.getPropertyValue('min-height')).toBe('');
    expect(scrollParentNode?.scrollTop).toBe(1264);

    await act(async () => {
      flushFrames();
    });
    if (scrollParentNode !== null) {
      const fireScroll = () => {
        const scrollEvent = new Event('scroll');
        Object.defineProperty(scrollEvent, 'target', { value: scrollParentNode });
        for (const entry of capturedScrollListeners) {
          if (entry.capture) entry.fn(scrollEvent);
        }
        for (const entry of capturedScrollListeners) {
          if (!entry.capture) entry.fn(scrollEvent);
        }
      };
      currentScrollHeight = 1364;
      scrollParentNode.scrollTop = 932;
      fireScroll();
      currentScrollHeight = 1400;
      streamObserver?.cb([], streamObserver.observer);
      expect(scrollParentNode.scrollTop).toBe(1000);

      await act(async () => {
        flushFrames();
      });
      scrollParentNode.scrollTop = 800;
      fireScroll();
      currentScrollHeight = 1500;
      streamObserver?.cb([], streamObserver.observer);
      expect(scrollParentNode.scrollTop).toBe(800);
    }
  });

  test('VirtuosoStream survives transient 12998->12124->13031 height dip without unpinning, skips layout reads on unchanged re-renders, and blocks stale scrollTo retries after wheel up', async () => {
    const { host, win, flushFrames } = installTestDom('/app');
    const scrollParentHolder: { el: HTMLDivElement | null } = { el: null };
    const capturedScrollListeners: Array<{ fn: (event: Event) => void; capture: boolean }> = [];
    const capturedWheelListeners: Array<(event: Event) => void> = [];
    let currentScrollHeight = 12998;
    const observers: Array<{
      cb: ResizeObserverCallback;
      observer: ResizeObserver;
      targets: Element[];
    }> = [];
    class DipResizeObserver {
      private record: {
        cb: ResizeObserverCallback;
        observer: ResizeObserver;
        targets: Element[];
      };
      constructor(cb: ResizeObserverCallback) {
        this.record = { cb, observer: this, targets: [] };
        observers.push(this.record);
      }
      observe(target: Element) {
        this.record.targets.push(target);
      }
      disconnect() {}
      unobserve() {}
      takeRecords(): ResizeObserverEntry[] {
        return [];
      }
    }
    Object.defineProperty(win, 'ResizeObserver', {
      value: DipResizeObserver,
      configurable: true,
    });
    Object.defineProperty(globalThis, 'ResizeObserver', {
      value: DipResizeObserver,
      configurable: true,
    });

    const makeKeys = (count: number) => Array.from({ length: count }, (_, i) => `msg-${i + 1}`);
    let updateKeys: ((next: string[]) => void) | null = null;
    let bumpRender: (() => void) | null = null;

    function TransientDipHarness() {
      const [keys, setKeys] = useState(() => makeKeys(100));
      const [tick, setTick] = useState(0);
      const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
      updateKeys = setKeys;
      bumpRender = () => setTick((t) => t + 1);
      const refCb = useRef((node: HTMLDivElement | null) => {
        if (node !== null) {
          scrollParentHolder.el = node;
          Object.defineProperty(node, 'clientHeight', { value: 698, configurable: true });
          Object.defineProperty(node, 'offsetHeight', { value: 698, configurable: true });
          Object.defineProperty(node, 'getBoundingClientRect', {
            value: () => ({
              x: 0,
              y: 0,
              top: 0,
              left: 0,
              right: 390,
              bottom: 698,
              width: 390,
              height: 698,
              toJSON: () => ({}),
            }),
            configurable: true,
          });
          Object.defineProperty(node, 'scrollHeight', {
            get: () => currentScrollHeight,
            configurable: true,
          });
          const origAdd = node.addEventListener.bind(node);
          node.addEventListener = (
            type: string,
            listener: EventListenerOrEventListenerObject,
            options?: boolean | AddEventListenerOptions,
          ) => {
            if (type === 'scroll' && typeof listener === 'function') {
              const capture =
                options === true ||
                (typeof options === 'object' && options !== null && options.capture === true);
              capturedScrollListeners.push({ fn: listener, capture });
            } else if (type === 'wheel' && typeof listener === 'function') {
              capturedWheelListeners.push(listener);
            }
            origAdd(type, listener, options);
          };
          Object.defineProperty(node, 'scrollTo', {
            value: (options?: ScrollToOptions | number, y?: number) => {
              const top = typeof options === 'number' ? (y ?? 0) : (options?.top ?? 0);
              node.scrollTop = top;
            },
            configurable: true,
          });
        }
        setScrollEl(node);
      });
      const mockContext = useMemo(() => ({ viewportHeight: 698, itemHeight: 120 }), []);
      return createElement(
        VirtuosoMockContext.Provider,
        { value: mockContext },
        createElement(
          'div',
          { ref: refCb.current, 'data-tick': tick },
          createElement(VirtuosoStream, {
            cacheKey: 'phone-dip',
            keys,
            scrollParent: scrollEl,
            initialScroll: 'bottom',
            followOutput: true,
            defaultItemHeight: 120,
            listTestId: 'chief-virtual-rows',
            renderRow: (idx: number) => createElement('div', { 'data-row': keys[idx] }, keys[idx]),
          }),
        ),
      );
    }

    mountRoot(host, createElement(TransientDipHarness));
    await act(async () => {
      for (let i = 0; i < 6; i += 1) flushFrames();
    });

    const scrollParentNode = scrollParentHolder.el;
    expect(scrollParentNode).not.toBeNull();
    const listEl = host.querySelector('[data-testid="chief-virtual-rows"]');
    expect(listEl).not.toBeNull();
    const streamObserver = observers.find(
      (o) =>
        scrollParentNode !== null &&
        o.targets.includes(scrollParentNode) &&
        o.targets.some((t) => t.getAttribute('data-testid') === 'chief-virtual-rows'),
    );
    expect(streamObserver).toBeDefined();
    expect(scrollParentNode?.scrollTop).toBe(12300);

    let listHeight = 12998;
    let rectReadCount = 0;
    if (listEl !== null) {
      Object.defineProperty(listEl, 'getBoundingClientRect', {
        value: () => {
          rectReadCount += 1;
          return {
            x: 0,
            y: 0,
            top: 0,
            left: 0,
            right: 390,
            bottom: listHeight,
            width: 390,
            height: listHeight,
            toJSON: () => ({}),
          };
        },
        configurable: true,
      });
    }

    await act(async () => {
      bumpRender?.();
      updateKeys?.(makeKeys(100));
    });
    expect(rectReadCount).toBe(0);

    await act(async () => {
      updateKeys?.(makeKeys(101));
    });
    expect(rectReadCount).toBeGreaterThanOrEqual(1);
    const readsAfterMutation = rectReadCount;
    await act(async () => {
      bumpRender?.();
      updateKeys?.(makeKeys(101));
    });
    expect(rectReadCount).toBe(readsAfterMutation);

    await act(async () => {
      flushFrames();
    });
    if (scrollParentNode !== null) {
      const fireScroll = () => {
        const scrollEvent = new Event('scroll');
        Object.defineProperty(scrollEvent, 'target', { value: scrollParentNode });
        for (const entry of capturedScrollListeners) {
          if (entry.capture) entry.fn(scrollEvent);
        }
        for (const entry of capturedScrollListeners) {
          if (!entry.capture) entry.fn(scrollEvent);
        }
      };

      currentScrollHeight = 12124;
      listHeight = 12124;
      scrollParentNode.scrollTop = 11426;
      streamObserver?.cb([], streamObserver.observer);

      currentScrollHeight = 13031;
      listHeight = 13031;
      fireScroll();
      expect(scrollParentNode.scrollTop).toBe(12333);

      await act(async () => {
        flushFrames();
      });
      currentScrollHeight = 13100;
      listHeight = 13100;
      streamObserver?.cb([], streamObserver.observer);
      expect(scrollParentNode.scrollTop).toBe(12402);

      await act(async () => {
        flushFrames();
      });
      const wheelUpEvent = new Event('wheel', { bubbles: true });
      Object.defineProperty(wheelUpEvent, 'deltaY', { value: -700 });
      for (const fn of capturedWheelListeners) {
        fn(wheelUpEvent);
      }
      scrollParentNode.scrollTop = 800;
      fireScroll();
      scrollParentNode.scrollTo({ top: 12000, behavior: 'auto' });
      expect(scrollParentNode.scrollTop).toBe(800);

      scrollParentNode.scrollTo({ top: 12402, behavior: 'instant' });
      expect(scrollParentNode.scrollTop).toBe(12402);
    }
  });

  test('useWarmConversationMessages skips excludeId before top-3 slice and schedules 150ms idle timeout while preserving excludeId=undefined compatibility', () => {
    const { doc, host, win } = installTestDom();
    const idleCalls: Array<{ cb: () => void; options?: IdleRequestOptions }> = [];
    win.requestIdleCallback = vi.fn((cb: () => void, options?: IdleRequestOptions) => {
      idleCalls.push({ cb, options });
      return idleCalls.length;
    });
    win.cancelIdleCallback = vi.fn();

    const fetchedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : String(input);
        fetchedUrls.push(url);
        return Response.json({ messages: [], nextCursor: null });
      }),
    );

    const qcExcluded = makeClient();
    function ExcludedProbe() {
      useWarmConversationMessages(['t1', 't2', 't3', 't4', 't5', 't6'], null, 't1');
      return null;
    }

    mountRoot(
      host,
      createElement(QueryClientProvider, { client: qcExcluded }, createElement(ExcludedProbe)),
    );

    expect(fetchedUrls).toHaveLength(0);
    expect(idleCalls).toHaveLength(1);
    expect(idleCalls[0]?.options).toEqual({ timeout: 150 });

    act(() => {
      idleCalls[0]?.cb();
    });

    expect(fetchedUrls.filter((u) => u.includes('/messages'))).toEqual([
      '/api/conversations/t2/messages',
      '/api/conversations/t3/messages',
      '/api/conversations/t4/messages',
    ]);

    const qcDefault = makeClient();
    fetchedUrls.length = 0;
    const defaultHost = doc.createElement('div');
    doc.body.appendChild(defaultHost);
    function DefaultProbe() {
      useWarmConversationMessages(['t1', 't2', 't3', 't4', 't5', 't6'], null);
      return null;
    }

    mountRoot(
      defaultHost,
      createElement(QueryClientProvider, { client: qcDefault }, createElement(DefaultProbe)),
    );

    expect(idleCalls).toHaveLength(2);
    act(() => {
      idleCalls[1]?.cb();
    });

    expect(fetchedUrls.filter((u) => u.includes('/messages'))).toEqual([
      '/api/conversations/t1/messages',
      '/api/conversations/t2/messages',
      '/api/conversations/t3/messages',
    ]);

    const qcLimited = makeClient();
    fetchedUrls.length = 0;
    const limitedHost = doc.createElement('div');
    doc.body.appendChild(limitedHost);
    function LimitedProbe() {
      useWarmConversationMessages(['t1', 't2', 't3', 't4', 't5', 't6'], null, 't1', 2);
      return null;
    }

    mountRoot(
      limitedHost,
      createElement(QueryClientProvider, { client: qcLimited }, createElement(LimitedProbe)),
    );

    expect(idleCalls).toHaveLength(3);
    act(() => {
      idleCalls[2]?.cb();
    });

    expect(fetchedUrls.filter((u) => u.includes('/messages'))).toEqual([
      '/api/conversations/t2/messages',
      '/api/conversations/t3/messages',
    ]);
  });

  test('ChiefRoot shields SettingsDialog inside SettingsModalSlot from background useChiefSurface re-renders', async () => {
    const { host, flushFrames } = installTestDom('/app/settings/routing');
    const qc = makeClient();
    const teamId = 'team-1';
    const threadId = 't-shield';
    qc.setQueryData(['chief', teamId, null], {
      chief: { id: 'c1', teamId, userId: 'u1', agent: { agentId: 'a1' }, lastTurnAt: null },
      agentActor: null,
      context: null,
      watches: [],
      wakes: [],
      conversationModel: null,
      outage: null,
    });
    qc.setQueryData(['chiefThreads', teamId], [
      {
        id: threadId,
        teamId,
        projectId: null,
        title: 'Coordinator',
        createdAt: 1_000,
        updatedAt: 1_000,
        lastTurnAt: 1_000,
        archivedAt: null,
        activeRun: null,
      },
    ]);
    qc.setQueryData(['projects', teamId], []);
    qc.setQueryData(['notifications', teamId], { unreadThreadIds: [] });
    qc.setQueryData(['session'], { id: 'u1', displayName: 'Owner', avatarUrl: null });
    qc.setQueryData(['messages', threadId, 'pages'], {
      pages: [{ messages: [], nextCursor: null }],
      pageParams: [null],
    });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ messages: [], nextCursor: null })));

    let settingsRenders = 0;
    let backgroundSurfaceRenders = 0;
    const seenMessageCounts: number[] = [];

    function BackgroundSurfaceSpy() {
      backgroundSurfaceRenders += 1;
      const root = useOptionalChiefRoot();
      seenMessageCounts.push(root?.surface.chiefData.stream?.length ?? 0);
      return createElement('div', { 'data-testid': 'bg-surface-spy' });
    }

    function SettingsSpy({ section }: { section: string }) {
      settingsRenders += 1;
      return createElement('div', { 'data-testid': 'spy-settings' }, section);
    }

    const router = createMemoryRouter(
      [
        {
          path: '*',
          element: createElement(ChiefRoot, {
            routes: [{ path: '/app', element: createElement(BackgroundSurfaceSpy) }],
            dialogRoutes: [],
            SettingsDialog: SettingsSpy,
          }),
          children: [{ path: '*', element: null }],
        },
      ],
      { initialEntries: ['/app/settings/routing'] },
    );

    mountRoot(
      host,
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          LiveDataContext.Provider,
          {
            value: {
              live: true,
              teamId,
              userName: 'Owner',
              user: { displayName: 'Owner', avatarUrl: null },
              instanceQuery: undefined,
            },
          },
          createElement(
            I18nProvider,
            { initialLocale: 'zh', children: createElement(RouterProvider, { router }) },
          ),
        ),
      ),
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
      flushFrames();
    });

    const rendersAtOpen = settingsRenders;
    const bgRendersBeforeUpdate = backgroundSurfaceRenders;
    expect(rendersAtOpen).toBeGreaterThanOrEqual(1);
    expect(seenMessageCounts.at(-1)).toBe(0);

    await act(async () => {
      qc.setQueryData(['messages', threadId, 'pages'], {
        pages: [
          {
            messages: [
              { id: 'm1', role: 'user', content: 'Background settled', createdAt: 2_000 },
            ],
            nextCursor: null,
          },
        ],
        pageParams: [null],
      });
      await new Promise((r) => setTimeout(r, 20));
      flushFrames();
    });

    expect(backgroundSurfaceRenders).toBeGreaterThan(bgRendersBeforeUpdate);
    expect(seenMessageCounts.at(-1)).toBe(1);
    expect(settingsRenders).toBe(rendersAtOpen);
  });

  test('ChiefConversation caches glances Map via WeakMap across channel remounts when archivedTodos reference is unchanged', async () => {
    const { host, flushFrames } = installTestDom();
    const qc = makeClient();
    const teamId = 'team-1';
    const makeTodo = (id: string, title: string, seqNum: number, archivedAt: number | null) =>
      todoRecordSchema.parse({
        id,
        teamId,
        projectId: 'proj-1',
        title,
        spec: title,
        phase: 'done',
        phaseAt: 1_000,
        seqNum,
        orderIndex: 0,
        latestBuildId: null,
        lastRunAt: null,
        hasChanges: false,
        hasPlan: false,
        buildHistory: [],
        sourceTodo: null,
        v: 2,
        createdBy: 'u1',
        ownerId: null,
        sourceBuildId: null,
        sourceKind: null,
        sourceRef: null,
        output: 'code',
        createdAt: 1_000,
        updatedAt: 1_000,
        archivedAt,
      });

    qc.setQueryData(
      ['todos', teamId],
      [makeTodo('todo-active', 'Active task', 1, null)],
    );
    qc.setQueryData(
      ['todos', teamId, 'archived'],
      [
        makeTodo('todo-arch-1', 'Archived 1', 2, 2_000),
        makeTodo('todo-arch-2', 'Archived 2', 3, 3_000),
      ],
    );
    qc.setQueryData(['projects', teamId], []);
    qc.setQueryData(['machines', teamId], []);
    qc.setQueryData(['notifications', teamId], { unreadThreadIds: [] });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json([])));

    const seenGlances: Array<ReadonlyMap<string, TodoGlance> | null> = [];
    function GlanceSpy() {
      seenGlances.push(useContext(TodoGlanceContext));
      return null;
    }

    let switchChannel: ((next: string) => void) | null = null;
    function ChannelRemountHarness() {
      const [chan, setChan] = useState('chan-1');
      switchChannel = setChan;
      const chief: ChiefContent = {
        bound: true,
        threadTitle: chan,
        threadId: chan,
        stream: [{ kind: 'user', id: `u-${chan}`, text: 'hello' }],
      };
      return createElement(
        VirtuosoMockContext.Provider,
        { value: { viewportHeight: 600, itemHeight: 60 } },
        createElement(
          ChiefScrollProvider,
          null,
          createElement(ChiefConversation, {
            key: chan,
            streamKey: chan,
            chief,
            hideComposer: true,
            lead: createElement(GlanceSpy),
          }),
        ),
      );
    }

    mountRoot(
      host,
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          LiveDataContext.Provider,
          {
            value: {
              live: true,
              teamId,
              userName: 'Owner',
              user: { displayName: 'Owner', avatarUrl: null },
              instanceQuery: undefined,
            },
          },
          createElement(
            MemoryRouter,
            { initialEntries: ['/app'] },
            createElement(I18nProvider, {
              initialLocale: 'zh',
              children: createElement(TooltipProvider, null, createElement(ChannelRemountHarness)),
            }),
          ),
        ),
      ),
    );
    await act(async () => {
      await Promise.resolve();
      flushFrames();
    });

    const firstMap = seenGlances.at(-1) ?? null;
    expect(firstMap).not.toBeNull();
    expect(firstMap?.has('todo-active')).toBe(true);
    expect(firstMap?.has('todo-arch-1')).toBe(true);
    expect(firstMap?.has('todo-arch-2')).toBe(true);

    await act(async () => {
      switchChannel?.('chan-2');
      await Promise.resolve();
      flushFrames();
    });

    const secondMap = seenGlances.at(-1) ?? null;
    expect(secondMap).toBe(firstMap);
  });

  test('ChiefRoot isolated createRoot shields real BoardPage, LeafWithLoc, and LeafWithRouteCtx across 8 Settings tab switches under StrictMode (cold & warm) with 0 React errors', async () => {
    const errorSpy = vi.spyOn(console, 'error');
    const warnSpy = vi.spyOn(console, 'warn');
    const teamId = 'team-1';
    const seedClient = () => {
      const client = makeClient();
      client.setQueryData(['instance'], {
        instance: { id: teamId, name: 'Team', createdAt: 0, plan: 'free', avatarStyle: null },
        singleUser: true,
      });
      client.setQueryData(['projects', teamId], [
        {
          id: 'proj-1',
          teamId,
          name: 'cairn',
          repoName: 'cairn',
          createdAt: 1_000,
          updatedAt: 1_000,
          archivedAt: null,
        },
      ]);
      client.setQueryData(['todos', teamId], []);
      client.setQueryData(['todos', teamId, 'archived'], []);
      client.setQueryData(['tasks', teamId], { entries: [] });
      client.setQueryData(['memories', teamId], []);
      client.setQueryData(['providers', teamId], { presets: [], providers: [], order: null });
      client.setQueryData(['model-routing', teamId], { connections: [] });
      client.setQueryData(['model-sources', teamId], { sources: [] });
      client.setQueryData(['machines', teamId], []);
      client.setQueryData(['chief', teamId, null], {
        chief: { id: 'c1', teamId, userId: 'u1', agent: { agentId: 'a1' }, lastTurnAt: null },
        agentActor: null,
        context: null,
        watches: [],
        wakes: [],
        conversationModel: null,
        outage: null,
      });
      client.setQueryData(['chiefThreads', teamId], [
        {
          id: 'chief-main',
          chiefId: 'c1',
          userId: 'u1',
          teamId,
          projectId: null,
          title: 'Coordinator',
          createdAt: 1_000,
          updatedAt: 1_000,
          lastTurnAt: null,
          activeRun: null,
        },
      ]);
      client.setQueryData(['notifications', teamId], { unreadThreadIds: [] });
      client.setQueryData(['session'], { id: 'u1', displayName: 'Owner', avatarUrl: null });
      client.setQueryData(['messages', 'chief-main', 'pages'], {
        pages: [{ messages: [], nextCursor: null }],
        pageParams: [null],
      });
      return client;
    };

    vi.stubGlobal('fetch', vi.fn(async () => Response.json([])));
    const tabs = ['account', 'routing', 'machines', 'skills', 'mcp', 'secrets', 'remote', 'im'];

    for (const mode of ['cold', 'warm'] as const) {
      const { host, flushFrames } = installTestDom(
        mode === 'cold' ? '/app/settings/routing' : '/app',
      );
      const qc = seedClient();
      let locLeafRenders = 0;
      let routeLeafRenders = 0;
      let navFnFromInside: ReturnType<typeof useNavigate> | null = null;
      const seenLocs: unknown[] = [];
      const seenRouteCtxs: unknown[] = [];

      const LeafWithLoc = memo(function LeafWithLoc() {
        locLeafRenders += 1;
        seenLocs.push(useLocation());
        navFnFromInside = useNavigate();
        return createElement(
          'div',
          { 'data-testid': 'bg-channel-link' },
          createElement(Link, { to: '/app?project=proj-1' }, 'chan'),
        );
      });

      const LeafWithRouteCtx = memo(function LeafWithRouteCtx() {
        routeLeafRenders += 1;
        seenRouteCtxs.push(useContext(UNSAFE_RouteContext));
        return null;
      });

      function RealBoardHarness() {
        return createElement(
          'div',
          { 'data-testid': 'real-board-wrapper' },
          createElement(LeafWithLoc),
          createElement(LeafWithRouteCtx),
          createElement(BoardPage),
        );
      }

      function SettingsSpy({ section }: { section: string }) {
        return createElement('div', { 'data-testid': 'spy-settings' }, section);
      }

      const router = createMemoryRouter(
        [
          {
            path: '*',
            element: createElement(ChiefRoot, {
              routes: [
                { path: '/app', element: createElement(RealBoardHarness) },
                { path: '/app/settings/:section?', element: null },
              ],
              dialogRoutes: [],
              SettingsDialog: SettingsSpy,
            }),
            children: [{ path: '*', element: null }],
          },
        ],
        { initialEntries: [mode === 'cold' ? '/app/settings/routing' : '/app'] },
      );

      mountRoot(
        host,
        createElement(
          StrictMode,
          null,
          createElement(
            QueryClientProvider,
            { client: qc },
            createElement(
              LiveDataContext.Provider,
              {
                value: {
                  live: true,
                  teamId,
                  userName: 'Owner',
                  user: { displayName: 'Owner', avatarUrl: null },
                  instanceQuery: undefined,
                },
              },
              createElement(I18nProvider, {
                initialLocale: 'zh',
                children: createElement(RouterProvider, { router }),
              }),
            ),
          ),
        ),
      );
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
        flushFrames();
      });

      if (mode === 'warm') {
        expect(host.querySelector('[data-route="board"]')).not.toBeNull();
        await act(async () => {
          await router.navigate('/app/settings/routing');
          await new Promise((r) => setTimeout(r, 10));
          flushFrames();
        });
      }

      const wrapperAtOpen = host.querySelector('[data-testid="real-board-wrapper"]');
      expect(wrapperAtOpen).not.toBeNull();
      expect(host.querySelector('[data-route="board"]')).not.toBeNull();
      const contentsHost = wrapperAtOpen?.parentElement;
      expect(contentsHost?.inert === true || contentsHost?.hasAttribute('inert') === true).toBe(true);

      const rendersLocAtOpen = locLeafRenders;
      const rendersRouteAtOpen = routeLeafRenders;
      expect(rendersLocAtOpen).toBeGreaterThanOrEqual(1);
      expect(rendersRouteAtOpen).toBeGreaterThanOrEqual(1);

      for (const tab of tabs) {
        await act(async () => {
          await router.navigate(`/app/settings/${tab}`);
          await new Promise((r) => setTimeout(r, 5));
          flushFrames();
        });
        expect(host.querySelector('[data-testid="spy-settings"]')?.textContent).toBe(tab);
      }

      expect(locLeafRenders).toBe(rendersLocAtOpen);
      expect(routeLeafRenders).toBe(rendersRouteAtOpen);
      expect(host.querySelector('[data-testid="real-board-wrapper"]')).toBe(wrapperAtOpen);
      expect(seenLocs.every((loc) => loc === seenLocs[0])).toBe(true);
      expect(seenRouteCtxs.every((ctx) => ctx === seenRouteCtxs[0])).toBe(true);

      await act(async () => {
        await router.navigate('/app');
        await new Promise((r) => setTimeout(r, 10));
        flushFrames();
      });
      expect(contentsHost?.inert).toBe(false);
      await act(async () => {
        navFnFromInside?.('/app?project=proj-1');
        await new Promise((r) => setTimeout(r, 10));
        flushFrames();
      });
      expect(router.state.location.pathname + router.state.location.search).toBe('/app?project=proj-1');

      await act(async () => {
        roots.pop()?.unmount();
      });
    }

    expect(errorSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test('LiveDataBridge masks healthy instance.isFetching churn while preserving Retry disabled state during instanceIsError refetch', async () => {
    const { host, flushFrames } = installTestDom('/app');
    const qc = makeClient();
    const teamId = 'team-1';
    let shouldFail = false;
    let resolveNextFetch: ((value: Response) => void) | null = null;

    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            resolveNextFetch = resolve;
          }),
      ),
    );

    qc.setQueryData(['bootstrap'], { ok: true });
    qc.setQueryData(['instance'], {
      instance: { id: teamId, name: 'Workspace' },
      singleUser: true,
    });
    qc.setQueryData(['session'], { id: 'u1', displayName: 'Owner', avatarUrl: null });
    qc.setQueryData(['machines', teamId], []);

    let consumerRenders = 0;
    const seenValues: Array<ReturnType<typeof useLiveData>> = [];

    const LiveConsumer = memo(function LiveConsumer() {
      consumerRenders += 1;
      const val = useLiveData();
      seenValues.push(val);
      return createElement('div', {
        'data-testid': 'instance-state',
        'data-error': String(val.instanceQuery?.isError ?? false),
        'data-fetching': String(val.instanceQuery?.isFetching ?? false),
      });
    });

    mountRoot(
      host,
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          I18nProvider,
          {
            initialLocale: 'zh',
            children: createElement(
              MemoryRouter,
              { initialEntries: ['/app'] },
              createElement(
                Routes,
                null,
                createElement(
                  Route,
                  { element: createElement(LiveDataBridge) },
                  createElement(Route, { path: '*', element: createElement(LiveConsumer) }),
                ),
              ),
            ),
          },
        ),
      ),
    );
    await act(async () => {
      await Promise.resolve();
      flushFrames();
    });

    const baselineRenders = consumerRenders;
    const baselineValue = seenValues.at(-1);
    expect(baselineValue?.instanceQuery?.isError).toBe(false);
    expect(baselineValue?.instanceQuery?.isFetching).toBe(false);

    let refetchPromise: Promise<unknown> | undefined;
    await act(async () => {
      refetchPromise = qc.refetchQueries({ queryKey: ['instance'] });
      await Promise.resolve();
    });
    expect(consumerRenders).toBe(baselineRenders);
    expect(seenValues.at(-1)).toBe(baselineValue);

    await act(async () => {
      resolveNextFetch?.(
        new Response(
          JSON.stringify({ instance: { id: teamId, name: 'Workspace' }, singleUser: true }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
      await refetchPromise;
    });
    expect(consumerRenders).toBe(baselineRenders);
    expect(seenValues.at(-1)).toBe(baselineValue);

    shouldFail = true;
    const errClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    errClient.setQueryData(['bootstrap'], { ok: true });
    errClient.setQueryData(['session'], { id: 'u1', displayName: 'Owner', avatarUrl: null });
    errClient.setQueryData(['machines', teamId], []);

    let rejectCount = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('/api/instance') && shouldFail) {
          rejectCount += 1;
          if (rejectCount === 1) {
            return new Response('down', { status: 500 });
          }
          return new Promise<Response>((resolve) => {
            resolveNextFetch = resolve;
          });
        }
        return Response.json({});
      }),
    );

    const errHost = host.ownerDocument?.createElement('div');
    host.ownerDocument?.body.appendChild(errHost!);
    const errSeen: Array<ReturnType<typeof useLiveData>> = [];
    function ErrConsumer() {
      errSeen.push(useLiveData());
      return null;
    }

    mountRoot(
      errHost!,
      createElement(
        QueryClientProvider,
        { client: errClient },
        createElement(
          I18nProvider,
          {
            initialLocale: 'zh',
            children: createElement(
              MemoryRouter,
              { initialEntries: ['/app'] },
              createElement(
                Routes,
                null,
                createElement(
                  Route,
                  { element: createElement(LiveDataBridge) },
                  createElement(Route, { path: '*', element: createElement(ErrConsumer) }),
                ),
              ),
            ),
          },
        ),
      ),
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
      flushFrames();
    });

    expect(errSeen.at(-1)?.instanceQuery?.isError).toBe(true);
    expect(errSeen.at(-1)?.instanceQuery?.isFetching).toBe(false);

    let retryPromise: unknown;
    await act(async () => {
      retryPromise = errSeen.at(-1)?.instanceQuery?.refetch();
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(errSeen.at(-1)?.instanceQuery?.isFetching).toBe(true);

    await act(async () => {
      resolveNextFetch?.(
        new Response(
          JSON.stringify({ instance: { id: teamId, name: 'Workspace' }, singleUser: true }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
      await retryPromise;
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(errSeen.at(-1)?.instanceQuery?.isError).toBe(false);
    expect(errSeen.at(-1)?.instanceQuery?.isFetching).toBe(false);

    let cachedErrResolve: ((value: Response) => void) | null = null;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('/api/instance')) {
          return new Promise<Response>((resolve) => {
            cachedErrResolve = resolve;
          });
        }
        return Response.json({});
      }),
    );
    const cachedErrClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    cachedErrClient.setQueryData(['bootstrap'], { ok: true });
    cachedErrClient.setQueryData(
      ['instance'],
      { instance: { id: teamId, name: 'Workspace' }, singleUser: true },
    );
    cachedErrClient.setQueryData(['session'], { id: 'u1', displayName: 'Owner', avatarUrl: null });
    cachedErrClient.setQueryData(['machines', teamId], []);
    const cachedState = cachedErrClient.getQueryCache().find({ queryKey: ['instance'] });
    cachedState?.setState({ status: 'error', error: new Error('stale-err'), isInvalidated: false });

    const cachedHost = host.ownerDocument?.createElement('div');
    host.ownerDocument?.body.appendChild(cachedHost!);
    const cachedSeen: Array<ReturnType<typeof useLiveData>> = [];
    function CachedErrConsumer() {
      cachedSeen.push(useLiveData());
      return null;
    }
    mountRoot(
      cachedHost!,
      createElement(
        QueryClientProvider,
        { client: cachedErrClient },
        createElement(
          I18nProvider,
          {
            initialLocale: 'zh',
            children: createElement(
              MemoryRouter,
              { initialEntries: ['/app'] },
              createElement(
                Routes,
                null,
                createElement(
                  Route,
                  { element: createElement(LiveDataBridge) },
                  createElement(Route, { path: '*', element: createElement(CachedErrConsumer) }),
                ),
              ),
            ),
          },
        ),
      ),
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 15));
      flushFrames();
    });
    expect(cachedSeen.at(-1)?.instanceQuery?.isError).toBe(true);
    expect(cachedSeen.at(-1)?.instanceQuery?.isFetching).toBe(false);

    let cachedRetryPromise: unknown;
    await act(async () => {
      cachedRetryPromise = cachedSeen.at(-1)?.instanceQuery?.refetch();
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(cachedSeen.at(-1)?.instanceQuery?.isError).toBe(true);
    expect(cachedSeen.at(-1)?.instanceQuery?.isFetching).toBe(true);

    await act(async () => {
      cachedErrResolve?.(
        new Response(
          JSON.stringify({ instance: { id: teamId, name: 'Workspace' }, singleUser: true }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
      await cachedRetryPromise;
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(cachedSeen.at(-1)?.instanceQuery?.isError).toBe(false);
    expect(cachedSeen.at(-1)?.instanceQuery?.isFetching).toBe(false);
  });

  test('CoordinatorGlyph clears stale runningTool on responding/thinking, preserves offline under tool phase on queueWait, and ChiefConversation avoids duplicate live-turn keys without user row', async () => {
    const errorSpy = vi.spyOn(console, 'error');
    const { host, flushFrames } = installTestDom('/app');
    const qc = makeClient();
    const threadId = 't-chief';
    const teamId = 'team-1';
    const blockedChief: ChiefContent = {
      bound: true,
      threadTitle: 'Coordinator',
      threadId,
      running: true,
      stream: [
        {
          kind: 'streaming',
          label: '排队中：等执行机上线',
          blocked: true,
          queueWait: { kind: 'machine-offline', machine: 'mac-1' },
        },
      ],
    };
    let setConversationChief: ((next: ChiefContent) => void) | null = null;

    function StatusHarness() {
      const root = useOptionalChiefRoot();
      const [overrideChief, setOverrideChief] = useState<ChiefContent | null>(null);
      setConversationChief = setOverrideChief;
      const conversationChief = overrideChief ?? root?.surface.chiefData ?? blockedChief;
      return createElement(
        VirtuosoMockContext.Provider,
        { value: { viewportHeight: 800, itemHeight: 60 } },
        createElement(
          ChiefScrollProvider,
          null,
          createElement(
            'div',
            null,
            createElement(CoordinatorGlyph, { inChat: true }),
            createElement(ChiefConversation, {
              chief: conversationChief,
              knownMessageIds: new Set<string>(),
              hideComposer: true,
            }),
          ),
        ),
      );
    }

    qc.setQueryData(['chief', teamId, null], {
      chief: { id: 'c1', teamId, userId: 'u1', agent: { agentId: 'a1' }, lastTurnAt: 2_000 },
      agentActor: null,
      context: null,
      watches: [],
      wakes: [],
      conversationModel: null,
      outage: null,
    });
    qc.setQueryData(['chiefThreads', teamId], [
      {
        id: threadId,
        teamId,
        projectId: null,
        title: 'Coordinator',
        createdAt: 1_000,
        lastTurnAt: 2_000,
        activeRun: { stepId: 's1', runId: 'r1', phase: 'running', tool: { toolName: 'bash' }, startedAt: 2_000 },
        turnRunning: true,
      },
    ]);
    qc.setQueryData(['projects', teamId], []);
    qc.setQueryData(['notifications', teamId], { unreadThreadIds: [] });
    qc.setQueryData(['session'], { id: 'u1', displayName: 'Owner', avatarUrl: null });
    qc.setQueryData(['messages', threadId, 'pages'], {
      pages: [{ messages: [{ id: 'u1', role: 'user', content: 'Check', createdAt: 1_000 }], nextCursor: null }],
      pageParams: [null],
    });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json([])));

    mountRoot(
      host,
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          LiveDataContext.Provider,
          {
            value: {
              live: true,
              teamId,
              userName: 'Owner',
              user: { displayName: 'Owner', avatarUrl: null },
              instanceQuery: undefined,
            },
          },
          createElement(
            MemoryRouter,
            { initialEntries: ['/app'] },
            createElement(I18nProvider, {
              initialLocale: 'zh',
              children: createElement(
                TooltipProvider,
                null,
                createElement(ChiefRoot, {
                  routes: [{ path: '/app', element: createElement(StatusHarness) }],
                  dialogRoutes: [],
                  SettingsDialog: () => null,
                }),
              ),
            }),
          ),
        ),
      ),
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
      flushFrames();
    });

    expect(host.querySelector('[data-chief-mark]')?.getAttribute('data-chief-mark')).toBe('run');

    act(() => {
      activityStore.set(threadId, { stepId: 's1', phase: 'responding', at: 2_100 });
    });
    expect(host.querySelector('[data-chief-mark]')?.getAttribute('data-chief-mark')).toBe('write');

    act(() => {
      activityStore.set(threadId, { stepId: 's1', phase: 'thinking', at: 2_200 });
    });
    expect(host.querySelector('[data-chief-mark]')?.getAttribute('data-chief-mark')).toBe('think');

    await act(async () => {
      qc.setQueryData(['chiefThreads', teamId], [
        {
          id: threadId,
          teamId,
          projectId: null,
          title: 'Coordinator',
          createdAt: 1_000,
          lastTurnAt: 2_000,
          activeRun: { stepId: 's1', runId: 'r1', phase: 'queued', startedAt: 2_000 },
          turnRunning: true,
          turnQueue: {
            blocked: { kind: 'machine-offline' },
            waitingFor: { id: 'm1', name: 'mac-1', lastSeenAt: 1_000 },
          },
        },
      ]);
      qc.setQueryData(['messages', threadId, 'pages'], {
        pages: [{ messages: [], nextCursor: null }],
        pageParams: [null],
      });
      setConversationChief?.(blockedChief);
      activityStore.set(threadId, { stepId: 's1', phase: 'tool', tool: 'bash', at: 2_300 });
      await new Promise((r) => setTimeout(r, 20));
      flushFrames();
    });
    expect(host.querySelector('[data-chief-mark]')?.getAttribute('data-chief-mark')).toBe('offline');

    const keys = chiefStreamRowKeys([
      {
        item: {
          kind: 'streaming',
          label: '排队中：等执行机上线',
          blocked: true,
          queueWait: { kind: 'machine-offline', machine: 'mac-1' },
        },
        i: 0,
      },
      {
        item: { kind: 'streaming', label: '正在回复…' },
        i: 1,
      },
    ]);
    expect(keys).toEqual(['streaming-wait-0', 'live-turn']);

    await act(async () => {
      liveTextStore.append(threadId, 'Second wave with no user row');
      flushFrames();
      await Promise.resolve();
      flushFrames();
    });
    expect(errorSpy).not.toHaveBeenCalled();
  });

  test('VirtuosoStream clears wheelUpGuard on immediate instant jump (<250ms) even when scrollTo dispatches a scroll event, and decouples initial settle from same-frame scroll', async () => {
    const { host, win, flushFrames } = installTestDom('/app');
    const scrollParentHolder: { el: HTMLDivElement | null } = { el: null };
    const capturedScrollListeners: Array<{ fn: (event: Event) => void; capture: boolean }> = [];
    const capturedWheelListeners: Array<(event: Event) => void> = [];
    const scrollWritesDuringInitialScroll: number[] = [];
    let currentScrollHeight = 1600;
    let inInitialScrollDispatch = false;

    const makeKeys = (count: number) => Array.from({ length: count }, (_, i) => `row-${i + 1}`);
    const keys = makeKeys(25);

    function DecoupleHarness() {
      const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
      const refCb = useRef((node: HTMLDivElement | null) => {
        if (node !== null) {
          scrollParentHolder.el = node;
          let internalTop = 200;
          Object.defineProperty(node, 'scrollTop', {
            get: () => internalTop,
            set: (next: number) => {
              if (inInitialScrollDispatch) {
                scrollWritesDuringInitialScroll.push(next);
              }
              internalTop = next;
            },
            configurable: true,
          });
          Object.defineProperty(node, 'clientHeight', { value: 400, configurable: true });
          Object.defineProperty(node, 'offsetHeight', { value: 400, configurable: true });
          Object.defineProperty(node, 'scrollHeight', {
            get: () => currentScrollHeight,
            configurable: true,
          });
          const origAdd = node.addEventListener.bind(node);
          node.addEventListener = (
            type: string,
            listener: EventListenerOrEventListenerObject,
            options?: boolean | AddEventListenerOptions,
          ) => {
            if (type === 'scroll' && typeof listener === 'function') {
              const capture =
                options === true ||
                (typeof options === 'object' && options !== null && options.capture === true);
              capturedScrollListeners.push({ fn: listener, capture });
            } else if (type === 'wheel' && typeof listener === 'function') {
              capturedWheelListeners.push(listener);
            }
            origAdd(type, listener, options);
          };
          Object.defineProperty(node, 'scrollTo', {
            value: (options?: ScrollToOptions | number, y?: number) => {
              const top = typeof options === 'number' ? (y ?? 0) : (options?.top ?? 0);
              node.scrollTop = top;
              const ev = new Event('scroll');
              Object.defineProperty(ev, 'target', { value: node });
              for (const entry of capturedScrollListeners) {
                if (entry.capture) entry.fn(ev);
              }
              for (const entry of capturedScrollListeners) {
                if (!entry.capture) entry.fn(ev);
              }
            },
            configurable: true,
          });
        }
        setScrollEl(node);
      });
      return createElement(
        VirtuosoMockContext.Provider,
        { value: { viewportHeight: 400, itemHeight: 64 } },
        createElement(
          'div',
          { ref: refCb.current },
          createElement(VirtuosoStream, {
            cacheKey: 'decouple-test',
            keys,
            scrollParent: scrollEl,
            initialScroll: 'bottom',
            followOutput: true,
            listTestId: 'chief-virtual-rows',
            renderRow: (idx: number) => createElement('div', { 'data-row': keys[idx] }, keys[idx]),
          }),
        ),
      );
    }

    const singleFrameQueue: Array<() => void> = [];
    win.requestAnimationFrame = (cb: () => void) => {
      singleFrameQueue.push(cb);
      return singleFrameQueue.length;
    };
    vi.stubGlobal('requestAnimationFrame', win.requestAnimationFrame);

    mountRoot(host, createElement(DecoupleHarness));
    const scrollParentNode = scrollParentHolder.el;
    expect(scrollParentNode).not.toBeNull();

    inInitialScrollDispatch = true;
    const initialScrollEv = new Event('scroll');
    Object.defineProperty(initialScrollEv, 'target', { value: scrollParentNode });
    for (const entry of capturedScrollListeners) {
      if (entry.capture) entry.fn(initialScrollEv);
    }
    inInitialScrollDispatch = false;
    expect(scrollWritesDuringInitialScroll).toEqual([]);

    await act(async () => {
      await Promise.resolve();
      const firstBatch = singleFrameQueue.splice(0);
      for (const cb of firstBatch) cb();
    });
    expect(scrollParentNode?.scrollTop).toBe(200);

    await act(async () => {
      for (let i = 0; i < 8 && singleFrameQueue.length > 0; i += 1) {
        const batch = singleFrameQueue.splice(0);
        for (const cb of batch) cb();
      }
      flushFrames();
    });
    expect(scrollParentNode?.scrollTop).toBe(1200);

    if (scrollParentNode !== null) {
      currentScrollHeight = 13100;
      act(() => {
        scrollParentNode.scrollTop = 12402;
        const wheelUpEvent = new Event('wheel', { bubbles: true });
        Object.defineProperty(wheelUpEvent, 'deltaY', { value: -700 });
        for (const fn of capturedWheelListeners) {
          fn(wheelUpEvent);
        }
        scrollParentNode.scrollTop = 800;
        const ev = new Event('scroll');
        Object.defineProperty(ev, 'target', { value: nodeOrParent(scrollParentNode) });
        for (const entry of capturedScrollListeners) {
          if (entry.capture) entry.fn(ev);
        }
        for (const entry of capturedScrollListeners) {
          if (!entry.capture) entry.fn(ev);
        }
      });

      act(() => {
        scrollParentNode.scrollTo({ top: 12000, behavior: 'auto' });
      });
      expect(scrollParentNode.scrollTop).toBe(800);

      act(() => {
        scrollParentNode.scrollTo({ top: 12402, behavior: 'instant' });
      });
      expect(scrollParentNode.scrollTop).toBe(12402);
    }
  });
});

function nodeOrParent(el: HTMLDivElement): HTMLDivElement {
  return el;
}
