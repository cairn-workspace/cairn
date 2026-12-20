import { createRoot, type Root } from 'react-dom/client';
import { vi } from 'vitest';

// A DOM just big enough for React roots, base-ui buttons and click/keyboard events in node tests.
export class TestEvent {
  target: ElementNode | null = null;
  defaultPrevented = false;
  stopped = false;
  readonly button = 0;
  readonly bubbles = true;
  readonly cancelable = true;

  constructor(
    readonly type: string,
    readonly options: { detail?: number; key?: string } = {},
  ) {}

  get detail() {
    return this.options.detail ?? 0;
  }
  get key() {
    return this.options.key;
  }
  get pointerType() {
    return 'mouse';
  }
  get pointerId() {
    return 1;
  }
  get clientX() {
    return 100;
  }
  get clientY() {
    return 0;
  }
  preventDefault() {
    this.defaultPrevented = true;
  }
  stopPropagation() {
    this.stopped = true;
  }
}

export class TextNode {
  readonly nodeType = 3;
  parentNode: ElementNode | null = null;
  constructor(public textContent: string) {}

  get nodeValue(): string {
    return this.textContent;
  }
  set nodeValue(value: string) {
    this.textContent = value;
  }
}

export class ElementNode {
  nodeType = 1;
  readonly namespaceURI = 'http://www.w3.org/1999/xhtml';
  readonly childNodes: Array<ElementNode | TextNode> = [];
  readonly attributes = new Map<string, string>();
  readonly listeners = new Map<string, Set<(event: TestEvent) => void>>();
  readonly style: Record<string, unknown> = {
    setProperty(name: string, value: string) {
      this[name] = value;
    },
    removeProperty(name: string) {
      delete this[name];
    },
  };
  parentNode: ElementNode | null = null;
  ownerDocument: DocumentNode | null = null;
  type = '';
  value = '';
  scrollTop = 0;

  constructor(readonly tagName: string) {}

  get nodeName() {
    return this.tagName;
  }
  get parentElement() {
    return this.parentNode;
  }
  get firstChild() {
    return this.childNodes[0] ?? null;
  }
  get id() {
    return this.getAttribute('id') ?? '';
  }
  get textContent() {
    return this.childNodes.map((child) => child.textContent).join('');
  }
  set textContent(text: string) {
    this.childNodes.splice(0);
    if (text) this.appendChild(new TextNode(text));
  }

  getAttribute(key: string) {
    return this.attributes.get(key) ?? null;
  }
  hasAttribute(key: string) {
    return this.attributes.has(key);
  }
  getBoundingClientRect() {
    return {
      top: 0,
      bottom: 0,
      left: 0,
      right: 0,
      width: 0,
      height: 0,
      x: 0,
      y: 0,
      toJSON() {},
    };
  }
  get isConnected() {
    return this.ownerDocument?.contains(this) ?? false;
  }
  focus = vi.fn((_options?: FocusOptions) => {
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  });
  scrollIntoView = vi.fn();
  contains(node: ElementNode) {
    return descendants(this).includes(node);
  }
  matches(selector: string) {
    const match = /^\[([^=]+)="([^"]+)"\]$/.exec(selector);
    return match !== null && this.getAttribute(match[1]!) === match[2];
  }
  querySelectorAll(selector: string) {
    return descendants(this).slice(1).filter((node) => node.matches(selector));
  }
  closest(selector: string): ElementNode | null {
    return this.matches(selector) ? this : this.parentElement?.closest(selector) ?? null;
  }
  setAttribute(key: string, value: string) {
    this.attributes.set(key, String(value));
    if (key === 'type') this.type = value;
  }
  removeAttribute(key: string) {
    this.attributes.delete(key);
  }
  appendChild(node: ElementNode | TextNode) {
    this.insertBefore(node, null);
  }
  insertBefore(node: ElementNode | TextNode, sibling: ElementNode | TextNode | null) {
    node.parentNode?.removeChild(node);
    node.parentNode = this;
    const index = sibling === null ? this.childNodes.length : this.childNodes.indexOf(sibling);
    this.childNodes.splice(index, 0, node);
  }
  removeChild(node: ElementNode | TextNode) {
    this.childNodes.splice(this.childNodes.indexOf(node), 1);
    node.parentNode = null;
  }
  addEventListener(type: string, listener: (event: TestEvent) => void, capture = false) {
    const key = `${type}:${capture}`;
    if (!this.listeners.has(key)) this.listeners.set(key, new Set());
    this.listeners.get(key)?.add(listener);
  }
  removeEventListener(type: string, listener: (event: TestEvent) => void, capture = false) {
    this.listeners.get(`${type}:${capture}`)?.delete(listener);
  }
  dispatchEvent(event: TestEvent) {
    event.target = this;
    const path: ElementNode[] = [];
    for (let node: ElementNode | null = this; node; node = node.parentNode) path.push(node);
    for (const capture of [true, false]) {
      for (const node of capture ? [...path].reverse() : path) {
        if (event.stopped) break;
        for (const listener of node.listeners.get(`${event.type}:${capture}`) ?? []) listener(event);
      }
    }
    return !event.defaultPrevented;
  }
}

export function descendants(node: ElementNode): ElementNode[] {
  return [
    node,
    ...node.childNodes.flatMap((child) =>
      child instanceof ElementNode ? descendants(child) : [],
    ),
  ];
}

export class DocumentNode extends ElementNode {
  defaultView: object = globalThis;
  readonly body = this.createElement('body');
  readonly documentElement = this.createElement('html');
  activeElement: ElementNode | null = null;
  elementFromPoint(_x: number, _y: number): ElementNode | null {
    return null;
  }

  constructor() {
    super('#document');
    this.nodeType = 9;
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.body);
  }

  createElement(tag: string) {
    const element = new ElementNode(tag.toUpperCase());
    element.ownerDocument = this;
    return element;
  }
  createElementNS(_namespace: string, tag: string) {
    return this.createElement(tag);
  }
  createTextNode(text: string) {
    return new TextNode(text);
  }
}

export function installDom(): { host: ElementNode } {
  const document = new DocumentNode();
  const win = {
    document,
    location: { pathname: '/app', href: 'https://cairn.local/app' },
    navigator: { language: 'zh-CN' },
    HTMLElement: ElementNode,
    HTMLIFrameElement: class HTMLIFrameElement {},
    Element: ElementNode,
    Node: class Node {},
    Text: TextNode,
    SVGElement: class SVGElement {},
    matchMedia: vi.fn(() => ({
      matches: false,
      media: '',
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(() => true),
    })),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(() => true),
  };
  document.defaultView = win;
  for (const [name, value] of Object.entries({
    document,
    window: win,
    navigator: win.navigator,
    HTMLElement: ElementNode,
    Element: ElementNode,
    Node: class Node {},
    Text: TextNode,
    SVGElement: class SVGElement {},
    HTMLIFrameElement: class HTMLIFrameElement {},
    Event: TestEvent,
    MouseEvent: TestEvent,
    PointerEvent: TestEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    vi.stubGlobal(name, value);
  }
  const host = document.createElement('div');
  document.body.appendChild(host);
  return { host };
}

export function createHostRoot(host: ElementNode): Root {
  return createRoot(host as unknown as Element);
}
