import type { ChiefGetResponse, ChiefThread, StreamRecord } from '@cairn/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { VirtuosoMockContext } from 'react-virtuoso';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { mapChief } from '../src/api/mappers.js';
import { LiveDataContext } from '../src/api/provider.js';
import { ChiefConversation, ChiefScrollProvider } from '../src/chief/chief-conversation.js';
import { ChiefStreamRow, chiefStreamRowKey } from '../src/chief/chief-message-rows.js';
import * as chiefSurface from '../src/chief/use-chief-surface.js';
import { LiveRow } from '../src/components/chat/live-row.js';
import { animateTypingToReplyMorph } from '../src/components/continuity-motion.js';
import { MessageScroller, MessageScrollerProvider } from '../src/components/ui/message-scroller.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { type TodoGlance, TodoGlanceContext } from '../src/detail/segments.js';
import type { ChiefContent, ChiefStreamItem } from '../src/fixtures/records.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { displayItemOfStreamRecord } from '../src/oar/stream-model.js';
import { useWorkerSends, workerChiefStream } from '../src/oar/worker-conversation.js';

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
      right: 320,
      bottom: 48,
      width: 320,
      height: 48,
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
  append(...nodes: Array<DomEl | DomText | string>) {
    for (const node of nodes) {
      if (typeof node === 'string') {
        if (this.ownerDocument !== null) this.appendChild(this.ownerDocument.createTextNode(node));
      } else {
        this.appendChild(node);
      }
    }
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
  override addEventListener() {}
  override removeEventListener() {}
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

function installTestDom() {
  const doc = new DomDoc();
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  const storage = createMemoryStorage();
  const win: Record<string, unknown> = {
    location: { pathname: '/app', search: '', href: 'https://cairn.local/app' },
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
    addEventListener: () => {},
    removeEventListener: () => {},
    requestAnimationFrame: (cb: (ts: number) => void) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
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
  const fakeEventSource = class {
    onopen: (() => void) | null = null;
    onmessage: ((ev: MessageEvent) => void) | null = null;
    onerror: (() => void) | null = null;
    readyState = 1;
    addEventListener() {}
    removeEventListener() {}
    close() {
      this.readyState = 2;
    }
  };
  const observerNoop = class {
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
  win.ResizeObserver = observerNoop;
  win.MutationObserver = observerNoop;
  win.IntersectionObserver = observerNoop;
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
  vi.stubGlobal('ResizeObserver', observerNoop);
  vi.stubGlobal('MutationObserver', observerNoop);
  vi.stubGlobal('IntersectionObserver', observerNoop);
  vi.stubGlobal('EventSource', fakeEventSource);
  vi.stubGlobal('CSS', { escape: (value: string) => value });
  vi.stubGlobal('navigator', { language: 'zh-CN', userAgent: 'Vitest' });
  vi.stubGlobal('requestAnimationFrame', win.requestAnimationFrame);
  vi.stubGlobal('cancelAnimationFrame', win.cancelAnimationFrame);
  vi.stubGlobal('getComputedStyle', getComputedStyleStub);
  return { doc, host, win };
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

function wrapProviders(children: ReactNode, live = false) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return createElement(QueryClientProvider, {
    client: qc,
    children: createElement(LiveDataContext.Provider, {
      value: {
        live,
        teamId: 'team-1',
        userName: 'ian',
        user: { displayName: 'ian', avatarUrl: null },
        instanceQuery: undefined,
      },
      children: createElement(MemoryRouter, {
        initialEntries: ['/app'],
        children: createElement(I18nProvider, {
          initialLocale: 'zh',
          children: createElement(TooltipProvider, {
            children: createElement(MessageScrollerProvider, {
              children: createElement(MessageScroller, { children }),
            }),
          }),
        }),
      }),
    }),
  });
}

afterEach(async () => {
  await act(async () => {
    while (roots.length > 0) roots.pop()?.unmount();
  });
  vi.unstubAllGlobals();
});

const ENV: ChiefGetResponse = {
  chief: {
    id: 'chief-u1-t1',
    userId: 'u1',
    teamId: 't1',
    agent: { agentId: 'agent-1' },
    lastTurnAt: null,
    createdAt: 0,
    tz: null,
  },
  agentActor: null,
  context: null,
  watches: [],
  wakes: [],
  outage: null,
};

function makeThread(patch: Partial<ChiefThread> = {}): ChiefThread {
  return {
    id: 'chief-1',
    chiefId: 'chief-u1-t1',
    userId: 'u1',
    teamId: 't1',
    projectId: null,
    title: 'Coordinator',
    createdAt: 1,
    updatedAt: 1,
    lastTurnAt: 1,
    session: { runtime: 'pi', id: 's1', openedAt: 1 },
    pendingSessionResumeAt: null,
    toolDefHashes: {},
    toolResultHashes: {},
    activeRun: null,
    ...patch,
  };
}

describe('send flow flicker regressions', () => {
  test('LiveStreamingContent preserves the exact typing-dots DOM element when text_delta starts', () => {
    const { host } = installTestDom();
    const root = mountRoot(
      host,
      wrapProviders(
        createElement(ChiefStreamRow, {
          item: { kind: 'streaming', label: '处理中…' },
        }),
      ),
    );
    const beforeTyping = host.querySelector('[data-testid="typing-dots"]');
    expect(beforeTyping).not.toBeNull();

    act(() => {
      root.render(
        wrapProviders(
          createElement(ChiefStreamRow, {
            item: { kind: 'streaming', label: '模型输出中…', text: '收到，开始排查。' },
          }),
        ),
      );
    });

    const afterTyping = host.querySelector('[data-testid="typing-dots"]');
    expect(afterTyping === beforeTyping).toBe(true);
    expect(host.querySelector('[data-testid="chief-streaming-text"]')?.textContent).toContain(
      '收到，开始排查。',
    );
    expect(host.querySelectorAll('[data-slot="typing-morph-ghost"]')).toHaveLength(0);
  });

  test('LiveStreamingContent keeps typing-dots mounted and hides started tasks until the settled robot reply', () => {
    const { host } = installTestDom();
    const started = ['todo-1'];
    const glances = new Map<string, TodoGlance>([
      ['todo-1', { phase: 'building', seq: 9, title: '统一消息气泡高亮范围' }],
    ]);
    const renderRow = (item: ChiefStreamItem) =>
      wrapProviders(
        createElement(TodoGlanceContext.Provider, {
          value: glances,
          children: createElement(ChiefStreamRow, { item, started }),
        }),
      );
    const root = mountRoot(host, renderRow({ kind: 'streaming', label: '等待模型响应…' }));
    const initialTyping = host.querySelector('[data-testid="typing-dots"]');
    expect(initialTyping).not.toBeNull();
    expect(host.querySelectorAll('[data-slot="message-bubble"]')).toHaveLength(0);
    expect(host.querySelectorAll('[data-testid="chief-inline-tasks"]')).toHaveLength(0);

    act(() => {
      root.render(
        renderRow({ kind: 'streaming', label: '模型输出中…', text: '已派发任务，由' }),
      );
    });
    expect(host.querySelector('[data-testid="typing-dots"]')).toBe(initialTyping);
    expect(host.querySelector('[data-testid="chief-streaming-text"]')?.textContent).toContain(
      '已派发任务，由',
    );
    expect(host.querySelectorAll('[data-testid="chief-inline-tasks"]')).toHaveLength(0);

    act(() => {
      root.render(
        renderRow({
          kind: 'robot',
          id: 'r-settled',
          markdown: '已派发任务并开始处理。',
          seconds: '',
        }),
      );
    });
    expect(host.querySelector('[data-testid="typing-dots"]')).toBeNull();
    expect(host.querySelector('[data-testid="chief-reply"]')?.textContent).toContain(
      '已派发任务并开始处理。',
    );
    expect(host.querySelectorAll('[data-testid="chief-inline-tasks"]')).toHaveLength(1);
  });

  test('LiveRow omits reply-enter when animateEnter={false} and preserves reply-enter after initial mount', () => {
    const { host } = installTestDom();
    const noEnterRoot = mountRoot(
      host,
      wrapProviders(
        createElement(LiveRow, { variant: 'chief', label: '处理中…', animateEnter: false }),
      ),
    );
    const suppressed = host.querySelector('[data-testid="typing-dots"]');
    expect(suppressed).not.toBeNull();
    expect(suppressed?.classList.contains('reply-enter')).toBe(false);
    act(() => {
      noEnterRoot.unmount();
    });

    const mountRootNode = mountRoot(
      host,
      wrapProviders(
        createElement(LiveRow, { variant: 'chief', label: '处理中…', animateEnter: true }),
      ),
    );
    const entering = host.querySelector('[data-testid="typing-dots"]');
    expect(entering?.classList.contains('reply-enter')).toBe(true);

    act(() => {
      mountRootNode.render(
        wrapProviders(
          createElement(LiveRow, { variant: 'chief', label: '等待模型响应…', animateEnter: false }),
        ),
      );
    });
    const updated = host.querySelector('[data-testid="typing-dots"]');
    expect(updated).toBe(entering);
    expect(updated?.classList.contains('reply-enter')).toBe(true);
  });

  test('ChiefConversation suppresses reply-enter replay when streaming shifts to a new key mid-turn', () => {
    const { host } = installTestDom();
    const renderChat = (chief: ChiefContent) =>
      wrapProviders(
        createElement(VirtuosoMockContext.Provider, {
          value: { viewportHeight: 1200, itemHeight: 60 },
          children: createElement(ChiefScrollProvider, {
            children: createElement(ChiefConversation, {
              chief,
              hideComposer: true,
            }),
          }),
        }),
      );

    const initialChief: ChiefContent = {
      bound: true,
      threadTitle: 'Coordinator',
      threadId: 't-mid',
      running: true,
      stream: [
        { kind: 'user', id: 'u1', text: '第一条' },
        { kind: 'streaming', label: '处理中…' },
      ],
    };
    const root = mountRoot(host, renderChat(initialChief));
    const initialDots = host.querySelector('[data-testid="typing-dots"]');
    expect(initialDots).not.toBeNull();
    expect(initialDots?.classList.contains('reply-enter')).toBe(true);

    const shiftedChief: ChiefContent = {
      ...initialChief,
      stream: [
        { kind: 'user', id: 'u1', text: '第一条' },
        { kind: 'user', id: 'u2', text: '第二条插话' },
        { kind: 'streaming', label: '等待模型响应…' },
      ],
    };
    act(() => {
      root.render(renderChat(shiftedChief));
    });

    const shiftedDots = host.querySelector('[data-testid="typing-dots"]');
    expect(shiftedDots).not.toBeNull();
    expect(shiftedDots?.classList.contains('reply-enter')).toBe(false);

    const switchedThreadChief: ChiefContent = {
      ...initialChief,
      threadId: 't-other',
      stream: [
        { kind: 'user', id: 'o1', text: '另一个线程' },
        { kind: 'streaming', label: '处理中…' },
      ],
    };
    act(() => {
      root.render(renderChat(switchedThreadChief));
    });
    const switchedDots = host.querySelector('[data-testid="typing-dots"]');
    expect(switchedDots).not.toBeNull();
    expect(switchedDots?.classList.contains('reply-enter')).toBe(true);

    act(() => {
      root.render(
        renderChat({
          bound: true,
          threadTitle: 'Coordinator',
          stream: [
            { kind: 'user', outboxKey: 'k-fresh', text: '首条消息', delivery: 'sending' },
            { kind: 'streaming', label: '处理中…' },
          ],
        }),
      );
    });
    const freshDots = host.querySelector('[data-testid="typing-dots"]');
    expect(freshDots?.classList.contains('reply-enter')).toBe(true);
    act(() => {
      root.render(
        renderChat({
          bound: true,
          threadTitle: 'Coordinator',
          threadId: 't-created',
          running: true,
          stream: [
            { kind: 'user', id: 'u-created', outboxKey: 'k-fresh', text: '首条消息' },
            { kind: 'streaming', label: '等待模型响应…' },
          ],
        }),
      );
    });
    const claimedDots = host.querySelector('[data-testid="typing-dots"]');
    expect(claimedDots).toBe(freshDots);

    act(() => {
      root.render(
        renderChat({
          bound: true,
          threadTitle: 'Coordinator',
          threadId: 't-created',
          running: true,
          stream: [
            { kind: 'user', id: 'u-created', text: '首条消息' },
            { kind: 'streaming', label: '等待模型响应…' },
          ],
        }),
      );
    });
    const remountedAfterClaim = host.querySelector('[data-testid="typing-dots"]');
    expect(remountedAfterClaim).not.toBe(freshDots);
    expect(remountedAfterClaim?.classList.contains('reply-enter')).toBe(false);
  });

  test('animateTypingToReplyMorph never creates 3-dot ghost or opacity-0 delayed blackout', () => {
    installTestDom();
    const childCalls: Array<{ frames: Keyframe[]; options: KeyframeAnimationOptions }> = [];
    const appended: Array<HTMLElement> = [];
    const mockChild = Object.assign(new DomEl('div'), {
      animate(frames: Keyframe[], options: KeyframeAnimationOptions) {
        childCalls.push({ frames, options });
        return { addEventListener() {}, cancel() {} };
      },
    });
    const mockBubble = Object.assign(new DomEl('div'), {
      append(...nodes: HTMLElement[]) {
        appended.push(...nodes);
      },
      animate() {
        return { addEventListener() {}, cancel() {} };
      },
    });
    mockBubble.appendChild(mockChild);

    animateTypingToReplyMorph(
      asHtmlElement(mockBubble),
      { width: 54, height: 38 },
      { reducedMotion: false },
    );

    expect(
      appended.filter((el) => el.getAttribute?.('data-slot') === 'typing-morph-ghost'),
    ).toHaveLength(0);
    expect(document.querySelectorAll('[data-slot="typing-morph-ghost"]')).toHaveLength(0);
    expect(childCalls.length).toBeGreaterThan(0);
    for (const call of childCalls) {
      expect(call.frames[0]?.opacity).not.toBe(0);
      expect(call.options.delay ?? 0).toBe(0);
    }
  });

  test('applyOptimisticChiefSend and mapChief keep healthy owner starts running without queued placeholder flicker', () => {
    const applyOptimisticChiefSend = (chiefSurface as Record<string, unknown>)
      .applyOptimisticChiefSend as
      | ((
          chief: ChiefContent,
          stream: ChiefStreamItem[],
          options: {
            connected: boolean;
            bound: boolean;
            hasOutage: boolean;
            sendInFlight: boolean;
            unlanded: readonly ChiefStreamItem[];
          },
        ) => ChiefContent)
      | undefined;
    expect(typeof applyOptimisticChiefSend).toBe('function');

    const baseChief: ChiefContent = {
      bound: true,
      threadTitle: 'Coordinator',
      noRunningTurn: true,
    };
    const sendingItem: ChiefStreamItem = {
      kind: 'user',
      outboxKey: 'k1',
      text: '你好',
      delivery: 'sending',
    };
    const optimistic = applyOptimisticChiefSend!(baseChief, [sendingItem], {
      connected: true,
      bound: true,
      hasOutage: false,
      sendInFlight: true,
      unlanded: [sendingItem],
    });
    expect(optimistic.running).toBe(true);
    expect(optimistic.noRunningTurn).toBeUndefined();

    const offline = applyOptimisticChiefSend!(baseChief, [sendingItem], {
      connected: false,
      bound: true,
      hasOutage: false,
      sendInFlight: false,
      unlanded: [sendingItem],
    });
    expect(offline.running).not.toBe(true);

    const ownerStarting = mapChief(ENV, {
      threads: [
        makeThread({
          activeRun: { phase: 'chief' },
          turnRunning: false,
          turnQueue: null,
          waitingRerun: null,
        }),
      ],
      activeThreadId: 'chief-1',
      messages: [{ id: 'u1', role: 'user', content: '你好', createdAt: 10 }],
    });
    expect(ownerStarting.running).toBe(true);
    expect(ownerStarting.noRunningTurn).toBeUndefined();

    const quotaWaitingSystemTurn = mapChief(ENV, {
      threads: [
        makeThread({
          activeRun: { phase: 'chief' },
          turnRunning: false,
          turnQueue: null,
          waitingRerun: null,
        }),
      ],
      activeThreadId: 'chief-1',
      messages: [
        { id: 'u1', role: 'user', content: '你好', createdAt: 10 },
        { id: 'a1', role: 'assistant', content: '上一轮回复。', createdAt: 11 },
      ],
    });
    expect(quotaWaitingSystemTurn.noRunningTurn).toBe(true);

    const parkedResend = applyOptimisticChiefSend!(
      { ...baseChief, waitingRerun: true },
      [sendingItem],
      {
        connected: true,
        bound: true,
        hasOutage: false,
        sendInFlight: true,
        unlanded: [sendingItem],
      },
    );
    expect(parkedResend.running).not.toBe(true);
    expect(parkedResend.noRunningTurn).toBe(true);

    const blockedStream = chiefSurface.appendOptimisticChiefStream(
      [{ kind: 'streaming', label: '排队中…', blocked: true }],
      [sendingItem],
      { connected: true, bound: true, hasOutage: false, sendInFlight: true, blocked: true },
    );
    expect(blockedStream).toHaveLength(2);
    const blockedResend = applyOptimisticChiefSend!(
      { ...baseChief, waitingTurn: { messageId: 'u-prev' } },
      blockedStream,
      {
        connected: true,
        bound: true,
        hasOutage: false,
        sendInFlight: true,
        unlanded: [sendingItem],
      },
    );
    expect(blockedResend.running).not.toBe(true);
    expect(blockedResend.noRunningTurn).toBe(true);
  });

  test('workerChiefStream preserves clientMessageId and useWorkerSends deduplicates early server echoes with stable key', async () => {
    const record = displayItemOfStreamRecord({
      sessionId: 'session-1',
      runEpoch: 1,
      oarSeq: 1,
      at: 1_000,
      globalSeq: 1,
      kind: 'user',
      payload: { text: '继续', clientMessageId: 'cm-99' },
    });
    expect(workerChiefStream([record], 'running')[0]).toMatchObject({
      kind: 'user',
      outboxKey: 'cm-99',
    });

    const { host } = installTestDom();
    let resolveSend: () => void = () => {};
    const sendInput = vi.fn(() => new Promise<void>((done) => (resolveSend = done)));
    type SendsResult = ReturnType<typeof useWorkerSends> & {
      stream?: readonly ChiefStreamItem[];
    };
    let latest: SendsResult | undefined;
    function Probe({ recorded }: { recorded: readonly ChiefStreamItem[] }) {
      latest = useWorkerSends(sendInput, recorded) as SendsResult;
      return null;
    }
    const root = mountRoot(host, createElement(Probe, { recorded: [] }));

    await act(async () => {
      latest?.send('继续运行');
    });
    const optimisticRow = latest?.rows[0];
    expect(optimisticRow).toMatchObject({ kind: 'user', text: '继续运行', delivery: 'sending' });
    const sendingKey = optimisticRow ? chiefStreamRowKey(optimisticRow, 0) : null;
    expect(typeof sendingKey).toBe('string');

    const echoed: ChiefStreamItem[] = [{ kind: 'user', id: 'srv-1', text: '继续运行' }];
    await act(async () => {
      root.render(createElement(Probe, { recorded: echoed }));
    });
    expect(latest?.rows).toEqual([]);
    expect(latest?.stream).toBeDefined();
    expect(latest?.stream).toHaveLength(1);
    expect(latest?.stream?.[0]).toMatchObject({ kind: 'user', id: 'srv-1', text: '继续运行' });
    expect(latest?.stream?.[0] ? chiefStreamRowKey(latest.stream[0], 0) : null).toBe(sendingKey);

    await act(async () => resolveSend());

    const olderPrepended: ChiefStreamItem[] = [
      { kind: 'user', id: 'older-0', text: '重复句子' },
      ...echoed,
    ];
    let rejectNext!: () => void;
    const mixedSend = vi.fn(() => {
      if (mixedSend.mock.calls.length === 1) {
        return new Promise<void>((_, rej) => {
          rejectNext = rej;
        });
      }
      return new Promise<void>(() => {});
    });
    let latest2: SendsResult | undefined;
    function Probe2({ recorded }: { recorded: readonly ChiefStreamItem[] }) {
      latest2 = useWorkerSends(mixedSend, recorded) as SendsResult;
      return null;
    }
    const { host: host2 } = installTestDom();
    const root2 = mountRoot(host2, createElement(Probe2, { recorded: echoed }));
    await act(async () => {
      latest2?.send('重复句子');
    });
    await act(async () => {
      rejectNext();
    });
    const failedKey = latest2?.rows[0]?.kind === 'user' ? latest2.rows[0].outboxKey : undefined;
    expect(latest2?.rows[0]).toMatchObject({ text: '重复句子', delivery: 'failed' });

    await act(async () => {
      root2.render(createElement(Probe2, { recorded: olderPrepended }));
    });
    expect(latest2?.rows[0]).toMatchObject({ text: '重复句子', delivery: 'failed' });

    await act(async () => {
      latest2?.send('重复句子');
    });
    await act(async () => {
      root2.render(
        createElement(Probe2, {
          recorded: [...olderPrepended, { kind: 'user', id: 'srv-sibling', text: '重复句子' }],
        }),
      );
    });
    expect(latest2?.rows).toHaveLength(1);
    expect(latest2?.rows[0]).toMatchObject({ outboxKey: failedKey, delivery: 'failed' });

    await act(async () => {
      if (failedKey !== undefined) latest2?.unsent.retry(failedKey);
    });
    expect(latest2?.rows).toHaveLength(1);
    expect(latest2?.rows[0]).toMatchObject({ outboxKey: failedKey, delivery: 'sending' });
  });
});
