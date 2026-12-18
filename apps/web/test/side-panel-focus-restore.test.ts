import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

function mountRoot(node: unknown): Root {
  return createRoot(node as Element);
}
import { afterEach, expect, test, vi } from 'vitest';
import { SidePanel } from '../src/components/side-panel.js';
import { I18nProvider } from '../src/i18n/provider.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FocusEl {
  nodeType = 1;
  childNodes: FocusEl[] = [];
  attributes = new Map<string, string>();
  parentNode: FocusEl | null = null;
  ownerDocument: FocusDoc | null = null;
  style = {
    props: new Map<string, string>(),
    setProperty(k: string, v: string) { this.props.set(k, v); },
    removeProperty(k: string) { this.props.delete(k); },
  };
  private _hidden = false;
  protected listeners = new Map<string, Set<() => void>>();
  constructor(readonly tagName: string) {}
  get nodeName() { return this.tagName; }
  get hidden() { return this._hidden; }
  set hidden(value: boolean) {
    this._hidden = Boolean(value);
    if (this._hidden) {
      this.attributes.set('hidden', '');
      const doc = this.ownerDocument;
      if (doc?.activeElement && this.contains(doc.activeElement)) doc.activeElement = doc.body;
    } else {
      this.attributes.delete('hidden');
    }
  }
  get isConnected(): boolean {
    let cur: FocusEl | null = this;
    while (cur !== null) {
      if (cur === this.ownerDocument || cur === this.ownerDocument?.body) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  contains(target: FocusEl | null): boolean {
    let cur = target;
    while (cur !== null) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  hasAttribute(k: string) { return this.attributes.has(k); }
  getAttribute(k: string) { return this.attributes.get(k) ?? null; }
  getAttributeNames() { return [...this.attributes.keys()]; }
  closest(selector: string): FocusEl | null {
    const parts = selector.split(',').map((s) => s.trim());
    let cur: FocusEl | null = this;
    while (cur !== null) {
      for (const part of parts) {
        if (part === '[hidden]' && (cur.hidden || cur.attributes.has('hidden'))) return cur;
        if (part === '[aria-hidden="true"]' && cur.attributes.get('aria-hidden') === 'true') return cur;
      }
      cur = cur.parentNode;
    }
    return null;
  }
  focus() {
    if (this.ownerDocument && this.isConnected && !this.closest('[hidden], [aria-hidden="true"]')) {
      this.ownerDocument.activeElement = this;
    }
  }
  appendChild(child: FocusEl) { child.parentNode = this; this.childNodes.push(child); return child; }
  insertBefore(child: FocusEl, before: FocusEl | null) {
    child.parentNode = this;
    const at = before === null ? -1 : this.childNodes.indexOf(before);
    if (at === -1) this.childNodes.push(child);
    else this.childNodes.splice(at, 0, child);
    return child;
  }
  removeChild(child: FocusEl) {
    const doc = this.ownerDocument;
    if (doc?.activeElement && child.contains(doc.activeElement)) doc.activeElement = doc.body;
    this.childNodes = this.childNodes.filter((c) => c !== child);
    child.parentNode = null;
    return child;
  }
  setAttribute(k: string, v: string) { this.attributes.set(k, v); if (k === 'hidden') this.hidden = true; }
  removeAttribute(k: string) { this.attributes.delete(k); if (k === 'hidden') this.hidden = false; }
  addEventListener(type: string, fn: () => void) {
    const set = this.listeners.get(type) ?? new Set();
    set.add(fn);
    this.listeners.set(type, set);
  }
  removeEventListener(type: string, fn: () => void) { this.listeners.get(type)?.delete(fn); }
  querySelector(selector: string): FocusEl | null {
    const wanted = /^\[data-testid="([^"]+)"\]$/.exec(selector)?.[1];
    if (wanted === undefined) return null;
    const visit = (node: FocusEl): FocusEl | null => {
      if (node.attributes.get('data-testid') === wanted) return node;
      for (const child of node.childNodes) {
        const hit = visit(child);
        if (hit !== null) return hit;
      }
      return null;
    };
    return visit(this);
  }
}

class FocusDoc extends FocusEl {
  documentElement: FocusEl;
  body: FocusEl;
  defaultView = globalThis;
  activeElement: FocusEl | null = null;
  constructor() {
    super('#document');
    this.nodeType = 9;
    this.ownerDocument = this;
    this.documentElement = new FocusEl('HTML');
    this.documentElement.ownerDocument = this;
    this.body = new FocusEl('BODY');
    this.body.ownerDocument = this;
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.body);
    this.activeElement = this.body;
  }
  createElement(tag: string) { const el = new FocusEl(tag.toUpperCase()); el.ownerDocument = this; return el; }
  createElementNS(_ns: string, tag: string) { return this.createElement(tag); }
  createTextNode(_text: string) { const el = new FocusEl('#text'); el.ownerDocument = this; return el; }
}

let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
});

function setupDom() {
  const doc = new FocusDoc();
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  vi.stubGlobal('document', doc);
  vi.stubGlobal('window', { innerWidth: 1440, document: doc, addEventListener: () => {}, removeEventListener: () => {} });
  vi.stubGlobal('HTMLElement', FocusEl);
  vi.stubGlobal('Element', FocusEl);
  vi.stubGlobal('Node', class Node {});
  vi.stubGlobal('Text', FocusEl);
  vi.stubGlobal('HTMLIFrameElement', class HTMLIFrameElement {});
  vi.stubGlobal('SVGElement', class SVGElement {});
  vi.stubGlobal('navigator', { language: 'zh-CN' });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  root = mountRoot(host);
  return { doc };
}

function PanelHarness({ mounted, hidden, showTrigger = true }: { mounted: boolean; hidden: boolean; showTrigger?: boolean }) {
  return createElement(I18nProvider, {
    initialLocale: 'zh',
    children: createElement(
      'div',
      null,
      showTrigger ? createElement('button', { type: 'button', 'data-testid': 'chat-artifact-html-open' }, 'Open') : null,
      createElement('textarea', { 'data-testid': 'chief-composer-input' }),
      createElement('button', { type: 'button', 'data-testid': 'outside-control' }, 'Outside'),
      mounted
        ? createElement(SidePanel, {
            label: 'Artifact',
            onDismiss: () => {},
            hidden,
            testId: 'artifact-panel',
            children: createElement('button', { type: 'button', 'data-testid': 'artifact-close' }, 'Close'),
          })
        : null,
    ),
  });
}

test('hiding a keep-alive SidePanel restores focus to the trigger button', async () => {
  const { doc } = setupDom();
  await act(async () => { root?.render(createElement(PanelHarness, { mounted: true, hidden: true })); });
  const trigger = doc.querySelector('[data-testid="chat-artifact-html-open"]');
  trigger?.focus();
  await act(async () => { root?.render(createElement(PanelHarness, { mounted: true, hidden: false })); });
  doc.querySelector('[data-testid="artifact-close"]')?.focus();
  await act(async () => { root?.render(createElement(PanelHarness, { mounted: true, hidden: true })); });
  expect(doc.activeElement?.getAttribute('data-testid')).toBe('chat-artifact-html-open');
});

test('hiding a SidePanel falls back to chief-composer-input when the trigger is removed', async () => {
  const { doc } = setupDom();
  await act(async () => { root?.render(createElement(PanelHarness, { mounted: true, hidden: true, showTrigger: true })); });
  doc.querySelector('[data-testid="chat-artifact-html-open"]')?.focus();
  await act(async () => { root?.render(createElement(PanelHarness, { mounted: true, hidden: false, showTrigger: true })); });
  doc.querySelector('[data-testid="artifact-close"]')?.focus();
  await act(async () => { root?.render(createElement(PanelHarness, { mounted: true, hidden: true, showTrigger: false })); });
  expect(doc.activeElement?.getAttribute('data-testid')).toBe('chief-composer-input');
});

test('unmounting an open SidePanel restores focus to the trigger button', async () => {
  const { doc } = setupDom();
  await act(async () => { root?.render(createElement(PanelHarness, { mounted: false, hidden: false })); });
  const trigger = doc.querySelector('[data-testid="chat-artifact-html-open"]');
  trigger?.focus();
  await act(async () => { root?.render(createElement(PanelHarness, { mounted: true, hidden: false })); });
  doc.querySelector('[data-testid="artifact-close"]')?.focus();
  await act(async () => { root?.render(createElement(PanelHarness, { mounted: false, hidden: false })); });
  expect(doc.activeElement?.getAttribute('data-testid')).toBe('chat-artifact-html-open');
});

test('closing a SidePanel does not steal focus when focus already moved outside', async () => {
  const { doc } = setupDom();
  await act(async () => { root?.render(createElement(PanelHarness, { mounted: true, hidden: true })); });
  doc.querySelector('[data-testid="chat-artifact-html-open"]')?.focus();
  await act(async () => { root?.render(createElement(PanelHarness, { mounted: true, hidden: false })); });
  const outside = doc.querySelector('[data-testid="outside-control"]');
  outside?.focus();
  await act(async () => { root?.render(createElement(PanelHarness, { mounted: true, hidden: true })); });
  expect(doc.activeElement?.getAttribute('data-testid')).toBe('outside-control');
});
