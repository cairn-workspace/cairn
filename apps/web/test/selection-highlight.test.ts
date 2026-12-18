import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  clearPinnedHighlightRanges,
  QUOTE_MARK_HIGHLIGHT,
  SELECTION_HIGHLIGHT_ATTR,
  selectableRangesFrom,
  setPinnedHighlightRanges,
  trackSelectionHighlight,
} from '../src/selection-highlight.js';

interface FakeStyle {
  userSelect: string;
  webkitUserSelect?: string;
}

class FakeNode {
  nodeType: number;
  parentElement: FakeElement | null = null;
  parentNode: FakeNode | null = null;
  isConnected = true;
  ownerDocument: FakeDocument;

  constructor(nodeType: number, ownerDocument: FakeDocument) {
    this.nodeType = nodeType;
    this.ownerDocument = ownerDocument;
  }
}

class FakeText extends FakeNode {
  data: string;

  constructor(data: string, ownerDocument: FakeDocument) {
    super(3, ownerDocument);
    this.data = data;
  }

  get length(): number {
    return this.data.length;
  }

  get textContent(): string {
    return this.data;
  }
}

class FakeElement extends FakeNode {
  tagName: string;
  attrs = new Map<string, string>();
  classes = new Set<string>();
  children: FakeNode[] = [];
  style: FakeStyle;

  constructor(
    tagName: string,
    ownerDocument: FakeDocument,
    style: FakeStyle = { userSelect: 'auto' },
  ) {
    super(1, ownerDocument);
    this.tagName = tagName.toUpperCase();
    this.style = style;
  }

  append(...nodes: FakeNode[]): void {
    for (const node of nodes) {
      node.parentNode = this;
      node.parentElement = this;
      this.children.push(node);
    }
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  matches(selector: string): boolean {
    const parts = selector.split(',').map((s) => s.trim());
    for (const part of parts) {
      if (part === 'input' && this.tagName === 'INPUT') return true;
      if (part === 'textarea' && this.tagName === 'TEXTAREA') return true;
      if (
        part === '[contenteditable]:not([contenteditable="false"])' &&
        this.attrs.has('contenteditable') &&
        this.attrs.get('contenteditable') !== 'false'
      ) {
        return true;
      }
      if (part === '.textLayer' && this.classes.has('textLayer')) return true;
      if (part === '.xterm' && this.classes.has('xterm')) return true;
    }
    return false;
  }

  closest(selector: string): FakeElement | null {
    let cur: FakeElement | null = this;
    while (cur !== null) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
}

function collectNodes(root: FakeNode): FakeNode[] {
  const list: FakeNode[] = [root];
  if (root instanceof FakeElement) {
    for (const child of root.children) {
      list.push(...collectNodes(child));
    }
  }
  return list;
}

class FakeRange {
  startContainer: FakeNode;
  startOffset: number;
  endContainer: FakeNode;
  endOffset: number;
  private doc: FakeDocument;

  constructor(doc: FakeDocument) {
    this.doc = doc;
    this.startContainer = doc.documentElement;
    this.startOffset = 0;
    this.endContainer = doc.documentElement;
    this.endOffset = 0;
  }

  get collapsed(): boolean {
    return this.startContainer === this.endContainer && this.startOffset === this.endOffset;
  }

  get commonAncestorContainer(): FakeNode {
    const ancestors = new Set<FakeNode>();
    for (let cur: FakeNode | null = this.startContainer; cur !== null; cur = cur.parentNode) {
      ancestors.add(cur);
    }
    for (let cur: FakeNode | null = this.endContainer; cur !== null; cur = cur.parentNode) {
      if (ancestors.has(cur)) return cur;
    }
    return this.doc.documentElement;
  }

  setStart(node: FakeNode, offset: number): void {
    this.startContainer = node;
    this.startOffset = offset;
  }

  setEnd(node: FakeNode, offset: number): void {
    this.endContainer = node;
    this.endOffset = offset;
  }

  private positionOrder(node: FakeNode, offset: number): number {
    const order = collectNodes(this.doc.documentElement);
    const idx = order.indexOf(node);
    return idx * 10_000 + offset;
  }

  comparePoint(node: FakeNode, offset: number): number {
    const point = this.positionOrder(node, offset);
    const start = this.positionOrder(this.startContainer, this.startOffset);
    const end = this.positionOrder(this.endContainer, this.endOffset);
    if (point < start) return -1;
    if (point > end) return 1;
    return 0;
  }

  intersectsNode(node: FakeNode): boolean {
    const order = collectNodes(this.doc.documentElement);
    const nodes = collectNodes(node);
    const first = order.indexOf(nodes[0] ?? node);
    const last = order.indexOf(nodes.at(-1) ?? node);
    const startIdx = order.indexOf(this.startContainer);
    const endIdx = order.indexOf(this.endContainer);
    return last >= startIdx && first <= endIdx;
  }

  toString(): string {
    if (this.startContainer instanceof FakeText && this.startContainer === this.endContainer) {
      return this.startContainer.data.slice(this.startOffset, this.endOffset);
    }
    return '';
  }
}

class FakeDocument {
  documentElement: FakeElement;
  defaultView: { getComputedStyle: (el: FakeElement) => FakeStyle };
  private listeners = new Map<string, Set<() => void>>();
  selection: {
    rangeCount: number;
    isCollapsed: boolean;
    anchorNode: FakeNode | null;
    focusNode: FakeNode | null;
    ranges: FakeRange[];
    getRangeAt: (i: number) => FakeRange;
  } | null = null;

  constructor() {
    this.documentElement = new FakeElement('html', this, { userSelect: 'auto' });
    this.defaultView = {
      getComputedStyle: (el) => el.style,
    };
  }

  createRange(): FakeRange {
    return new FakeRange(this);
  }

  createTreeWalker(
    root: FakeNode,
    _whatToShow: number,
    filter?: { acceptNode: (node: FakeNode) => number },
  ) {
    const items: FakeNode[] = [];
    const visit = (node: FakeNode): void => {
      if (node !== root) {
        const verdict = filter?.acceptNode(node) ?? 1;
        if (verdict === 2) return;
        if (verdict === 1) items.push(node);
      }
      if (node instanceof FakeElement) {
        for (const child of node.children) visit(child);
      }
    };
    visit(root);
    let cursor = 0;
    return {
      nextNode(): FakeNode | null {
        const item = items[cursor];
        cursor += 1;
        return item ?? null;
      },
    };
  }

  addEventListener(type: string, cb: () => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(cb);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, cb: () => void): void {
    this.listeners.get(type)?.delete(cb);
  }

  dispatchSelectionChange(): void {
    for (const cb of this.listeners.get('selectionchange') ?? []) cb();
  }

  getSelection() {
    return this.selection;
  }

  setFakeSelection(ranges: FakeRange[], anchorNode: FakeNode | null, focusNode: FakeNode | null) {
    this.selection = {
      rangeCount: ranges.length,
      isCollapsed: ranges.length === 0 || (ranges[0]?.collapsed ?? true),
      anchorNode,
      focusNode,
      ranges,
      getRangeAt: (i) => ranges[i]!,
    };
    this.dispatchSelectionChange();
  }
}

class FakeHighlight extends Set<Range> {}

describe('selection-highlight engine', () => {
  const originalCSS = (globalThis as { CSS?: unknown }).CSS;
  const originalHighlight = (globalThis as { Highlight?: unknown }).Highlight;
  const originalNodeFilter = (globalThis as { NodeFilter?: unknown }).NodeFilter;

  beforeEach(() => {
    const highlights = new Map<string, FakeHighlight>();
    (globalThis as { CSS?: unknown }).CSS = { highlights };
    (globalThis as { Highlight?: unknown }).Highlight = FakeHighlight;
    (globalThis as { NodeFilter?: unknown }).NodeFilter = {
      SHOW_ELEMENT: 1,
      SHOW_TEXT: 4,
      FILTER_ACCEPT: 1,
      FILTER_REJECT: 2,
      FILTER_SKIP: 3,
    };
  });

  afterEach(() => {
    (globalThis as { CSS?: unknown }).CSS = originalCSS;
    (globalThis as { Highlight?: unknown }).Highlight = originalHighlight;
    (globalThis as { NodeFilter?: unknown }).NodeFilter = originalNodeFilter;
  });

  it('returns cloned sub-range on single selectable text node fast path', () => {
    const doc = new FakeDocument();
    const bubble = new FakeElement('div', doc, { userSelect: 'text' });
    const text = new FakeText('hello cairn', doc);
    bubble.append(text);
    doc.documentElement.append(bubble);

    const range = doc.createRange();
    range.setStart(text, 6);
    range.setEnd(text, 11);

    const split = selectableRangesFrom(range as unknown as Range);
    expect(split).toHaveLength(1);
    expect(split[0]?.toString()).toBe('cairn');
  });

  it('skips text inside user-select: none including WebKit webkitUserSelect: text child quirk', () => {
    const doc = new FakeDocument();
    const body = new FakeElement('body', doc, { userSelect: 'none', webkitUserSelect: 'text' });
    const chromeSpan = new FakeElement('span', doc, {
      userSelect: 'auto',
      webkitUserSelect: 'text',
    });
    const chromeText = new FakeText('sidebar label', doc);
    chromeSpan.append(chromeText);
    body.append(chromeSpan);
    doc.documentElement.append(body);

    const range = doc.createRange();
    range.setStart(chromeText, 0);
    range.setEnd(chromeText, 7);
    expect(selectableRangesFrom(range as unknown as Range)).toEqual([]);
  });

  it('splits multi-node ranges across select-none badges and code headers into selectable text runs only', () => {
    const doc = new FakeDocument();
    const reply = new FakeElement('div', doc, { userSelect: 'auto' });
    const bubble = new FakeElement('div', doc, { userSelect: 'text' });
    const p = new FakeElement('p', doc, { userSelect: 'auto' });
    const lead = new FakeText('由 ', doc);
    const pill = new FakeElement('a', doc, { userSelect: 'auto' });
    const title = new FakeText('修复胶囊', doc);
    const status = new FakeElement('span', doc, { userSelect: 'none', webkitUserSelect: 'text' });
    status.append(new FakeText('执行中', doc));
    const tail = new FakeText(' 完成', doc);
    pill.append(new FakeElement('span', doc, { userSelect: 'none' }), title, status);
    p.append(lead, pill, tail);
    bubble.append(p);

    const codeCard = new FakeElement('div', doc, { userSelect: 'auto' });
    const codeHead = new FakeElement('div', doc, { userSelect: 'none' });
    codeHead.append(new FakeText('ts', doc));
    const pre = new FakeElement('pre', doc, { userSelect: 'text' });
    const codeText = new FakeText('const ok = true;', doc);
    pre.append(codeText);
    codeCard.append(codeHead, pre);

    reply.append(bubble, codeCard);
    doc.documentElement.append(reply);

    const range = doc.createRange();
    range.setStart(lead, 0);
    range.setEnd(codeText, 8);
    const split = selectableRangesFrom(range as unknown as Range);
    expect(split.map((r) => r.toString())).toEqual(['由 ', '修复胶囊', ' 完成', 'const ok']);
  });

  it('skips native-selection targets (input, textarea, contenteditable, .textLayer, .xterm) and disconnected ranges', () => {
    const doc = new FakeDocument();
    const textarea = new FakeElement('textarea', doc, { userSelect: 'text' });
    const taText = new FakeText('reply body', doc);
    textarea.append(taText);

    const ce = new FakeElement('div', doc, { userSelect: 'text' });
    ce.setAttribute('contenteditable', 'plaintext-only');
    const ceText = new FakeText('composer text', doc);
    ce.append(ceText);

    const xterm = new FakeElement('div', doc, { userSelect: 'text' });
    xterm.classes.add('xterm');
    const xText = new FakeText('ls -la', doc);
    xterm.append(xText);

    doc.documentElement.append(textarea, ce, xterm);

    for (const text of [taText, ceText, xText]) {
      const r = doc.createRange();
      r.setStart(text, 0);
      r.setEnd(text, text.length);
      expect(selectableRangesFrom(r as unknown as Range)).toEqual([]);
    }

    const detached = new FakeText('detached', doc);
    detached.isConnected = false;
    const dr = doc.createRange();
    dr.setStart(detached, 0);
    dr.setEnd(detached, 4);
    expect(selectableRangesFrom(dr as unknown as Range)).toEqual([]);
  });

  it('tracks live selection in single cairn-quote highlight while preserving pinned quote ranges', () => {
    const doc = new FakeDocument();
    const bubble = new FakeElement('div', doc, { userSelect: 'text' });
    const t1 = new FakeText('first quote', doc);
    const t2 = new FakeText('second live', doc);
    bubble.append(t1, t2);
    doc.documentElement.append(bubble);

    const stop = trackSelectionHighlight(doc as unknown as Document);
    expect(doc.documentElement.getAttribute(SELECTION_HIGHLIGHT_ATTR)).toBe('');

    const pinKey = Symbol('pin');
    const pinnedRange = doc.createRange();
    pinnedRange.setStart(t1, 0);
    pinnedRange.setEnd(t1, 5);
    setPinnedHighlightRanges(doc as unknown as Document, pinKey, [
      pinnedRange as unknown as Range,
    ]);

    const liveRange = doc.createRange();
    liveRange.setStart(t2, 0);
    liveRange.setEnd(t2, 6);
    doc.setFakeSelection([liveRange], t2, t2);

    const highlight = CSS.highlights.get(QUOTE_MARK_HIGHLIGHT) as unknown as FakeHighlight;
    expect(highlight).toBeDefined();
    expect([...highlight].map((r) => r.toString())).toEqual(['first', 'second']);

    doc.setFakeSelection([], null, null);
    expect([...highlight].map((r) => r.toString())).toEqual(['first']);

    clearPinnedHighlightRanges(doc as unknown as Document, pinKey);
    expect(highlight.size).toBe(0);

    stop();
    expect(doc.documentElement.getAttribute(SELECTION_HIGHLIGHT_ATTR)).toBeNull();
  });

  it('degrades gracefully to no-op when CSS.highlights is unavailable', () => {
    delete (globalThis as { CSS?: unknown }).CSS;
    const doc = new FakeDocument();
    const stop = trackSelectionHighlight(doc as unknown as Document);
    expect(doc.documentElement.getAttribute(SELECTION_HIGHLIGHT_ATTR)).toBeNull();
    stop();
  });
});

describe('selection consistency CSS and inline chrome contracts', () => {
  const appCss = readFileSync(resolve(import.meta.dirname, '../src/styles/app.css'), 'utf8');
  const segments = readFileSync(resolve(import.meta.dirname, '../src/detail/segments.tsx'), 'utf8');
  const statusGlyph = readFileSync(
    resolve(import.meta.dirname, '../src/components/status-glyph.tsx'),
    'utf8',
  );

  it('suppresses native ::selection under forced-colors: none when custom selection highlight is active and restores editable fields', () => {
    expect(appCss).toMatch(
      /@media\s*\(forced-colors:\s*none\)\s*\{[^}]*html\[data-selection-highlight\]\s+::selection\s*\{[^}]*background:\s*transparent;/s,
    );
    expect(appCss).toMatch(
      /html\[data-selection-highlight\][^}]*input,\s*textarea,\s*\[contenteditable\]:not\(\[contenteditable="false"\]\),\s*\.xterm/s,
    );
  });

  it('marks inline task status badges, unread dots, and status glyphs select-none', () => {
    expect(segments).toMatch(
      /data-slot="task-mention-status"[\s\S]*?select-none/,
    );
    expect(segments).toMatch(
      /data-slot="task-mention-unread"[\s\S]*?select-none/,
    );
    expect(statusGlyph).toMatch(/data-glyph=\{kind\}[\s\S]*?select-none/);
  });
});
