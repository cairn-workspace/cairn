import { vi } from 'vitest';

export interface PresenceDom {
  host: unknown;
  win: {
    location: { pathname: string; href: string };
    dispatchEvent: (event: { type: string }) => void;
    [key: string]: unknown;
  };
  doc: unknown;
}

export function installPresenceDom(
  opts: {
    visibilityState?: string;
    hasFocus?: () => boolean;
    localStorage?: Storage | 'throws';
  } = {},
): PresenceDom {
  class MiniEl {
    nodeType = 1;
    childNodes: MiniEl[] = [];
    attributes = new Map<string, string>();
    parentNode: MiniEl | null = null;
    ownerDocument: MiniDoc | null = null;
    protected listeners = new Map<string, Set<() => void>>();
    constructor(readonly tagName: string) {}
    get nodeName() {
      return this.tagName;
    }
    appendChild(child: MiniEl) {
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    insertBefore(child: MiniEl, before: MiniEl | null) {
      child.parentNode = this;
      const at = before === null ? -1 : this.childNodes.indexOf(before);
      if (at === -1) this.childNodes.push(child);
      else this.childNodes.splice(at, 0, child);
      return child;
    }
    removeChild(child: MiniEl) {
      this.childNodes = this.childNodes.filter((c) => c !== child);
      child.parentNode = null;
      return child;
    }
    setAttribute(k: string, v: string) {
      this.attributes.set(k, v);
    }
    removeAttribute(k: string) {
      this.attributes.delete(k);
    }
    addEventListener(type: string, fn: () => void) {
      const set = this.listeners.get(type) ?? new Set();
      set.add(fn);
      this.listeners.set(type, set);
    }
    removeEventListener(type: string, fn: () => void) {
      this.listeners.get(type)?.delete(fn);
    }
  }
  class MiniDoc extends MiniEl {
    documentElement: MiniEl;
    body: MiniEl;
    defaultView = globalThis;
    activeElement: MiniEl | null = null;
    constructor() {
      super('#document');
      this.nodeType = 9;
      this.documentElement = new MiniEl('HTML');
      this.body = new MiniEl('BODY');
    }
    get visibilityState() {
      return opts.visibilityState ?? 'visible';
    }
    hasFocus() {
      return opts.hasFocus?.() ?? true;
    }
    createElement(tag: string) {
      const el = new MiniEl(tag.toUpperCase());
      el.ownerDocument = this;
      return el;
    }
    createElementNS(_ns: string, tag: string) {
      return this.createElement(tag);
    }
    createTextNode(_text: string) {
      const el = new MiniEl('#text');
      el.ownerDocument = this;
      return el;
    }
  }
  const winListeners = new Map<string, Set<() => void>>();
  const doc = new MiniDoc();
  const host = doc.createElement('div');
  const win: PresenceDom['win'] = {
    location: { pathname: '/app', href: 'https://cairn.local/app' },
    document: doc,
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
  };
  if (opts.localStorage === 'throws') {
    Object.defineProperty(win, 'localStorage', {
      configurable: true,
      get: () => {
        throw new DOMException('Storage unavailable', 'SecurityError');
      },
    });
  } else if (opts.localStorage !== undefined) {
    win.localStorage = opts.localStorage;
  }
  vi.stubGlobal('document', doc);
  vi.stubGlobal('window', win);
  vi.stubGlobal('HTMLElement', MiniEl);
  vi.stubGlobal('Element', MiniEl);
  vi.stubGlobal('Node', class Node {});
  vi.stubGlobal('Text', MiniEl);
  vi.stubGlobal('HTMLIFrameElement', class HTMLIFrameElement {});
  vi.stubGlobal('SVGElement', class SVGElement {});
  vi.stubGlobal('navigator', { language: 'zh-CN' });
  return { doc, win, host };
}
