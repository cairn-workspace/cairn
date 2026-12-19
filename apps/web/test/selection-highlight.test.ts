import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chatBubbleGroups, chatBubbleGroupMatchesQuote } from '../src/lib/markdown.js';
import {
  createSelectionHighlightController,
  type HighlightDriver,
  QUOTE_MARK_HIGHLIGHT,
  SELECTION_HIGHLIGHT_ATTR,
  type SelectableComputedStyle,
  type SelectableDocument,
  type SelectableElement,
  type SelectableNode,
  type SelectableRange,
  type SelectableSelection,
  type SelectableText,
  selectableRangesIn,
} from '../src/selection-highlight.js';

class FakeNode implements SelectableNode {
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

class FakeText extends FakeNode implements SelectableText {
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

class FakeElement extends FakeNode implements SelectableElement {
  tagName: string;
  attrs = new Map<string, string>();
  classes = new Set<string>();
  children: FakeNode[] = [];
  style: SelectableComputedStyle;

  constructor(
    tagName: string,
    ownerDocument: FakeDocument,
    style: SelectableComputedStyle = { userSelect: 'auto' },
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

function collectNodes(root: SelectableNode): SelectableNode[] {
  const list: SelectableNode[] = [root];
  if (root instanceof FakeElement) {
    for (const child of root.children) {
      list.push(...collectNodes(child));
    }
  }
  return list;
}

class FakeRange implements SelectableRange {
  startContainer: SelectableNode;
  startOffset: number;
  endContainer: SelectableNode;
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

  get commonAncestorContainer(): SelectableNode {
    const ancestors = new Set<SelectableNode>();
    for (
      let cur: FakeNode | null =
        this.startContainer instanceof FakeNode ? this.startContainer : null;
      cur !== null;
      cur = cur.parentNode
    ) {
      ancestors.add(cur);
    }
    for (
      let cur: FakeNode | null = this.endContainer instanceof FakeNode ? this.endContainer : null;
      cur !== null;
      cur = cur.parentNode
    ) {
      if (ancestors.has(cur)) return cur;
    }
    return this.doc.documentElement;
  }

  setStart(node: SelectableNode, offset: number): void {
    this.startContainer = node;
    this.startOffset = offset;
  }

  setEnd(node: SelectableNode, offset: number): void {
    this.endContainer = node;
    this.endOffset = offset;
  }

  private positionOrder(node: SelectableNode, offset: number): number {
    const order = collectNodes(this.doc.documentElement);
    const idx = order.indexOf(node);
    return idx * 10_000 + offset;
  }

  comparePoint(node: SelectableNode, offset: number): number {
    const point = this.positionOrder(node, offset);
    const start = this.positionOrder(this.startContainer, this.startOffset);
    const end = this.positionOrder(this.endContainer, this.endOffset);
    if (point < start) return -1;
    if (point > end) return 1;
    return 0;
  }

  intersectsNode(node: SelectableNode): boolean {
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

class FakeDocument implements SelectableDocument<FakeRange> {
  documentElement: FakeElement;
  defaultView: { getComputedStyle: (el: FakeElement) => SelectableComputedStyle };
  private listeners = new Map<string, Set<() => void>>();
  selection: SelectableSelection<FakeRange> | null = null;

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
    root: SelectableNode,
    _whatToShow: number,
    filter?: { acceptNode: (node: SelectableNode) => number },
  ) {
    const items: SelectableNode[] = [];
    const visit = (node: SelectableNode): void => {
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
      nextNode(): SelectableNode | null {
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

  getSelection(): SelectableSelection<FakeRange> | null {
    return this.selection;
  }

  setFakeSelection(
    ranges: FakeRange[],
    anchorNode: SelectableNode | null,
    focusNode: SelectableNode | null,
  ) {
    this.selection = {
      rangeCount: ranges.length,
      isCollapsed: ranges.length === 0 || (ranges[0]?.collapsed ?? true),
      anchorNode,
      focusNode,
      getRangeAt: (i) => {
        const item = ranges[i];
        if (item === undefined) throw new RangeError(`No range at ${i}`);
        return item;
      },
    };
    this.dispatchSelectionChange();
  }
}

class FakeHighlight extends Set<FakeRange> {}

describe('selection-highlight engine', () => {
  let highlights: Map<string, FakeHighlight>;
  let driver: HighlightDriver<FakeRange>;

  beforeEach(() => {
    highlights = new Map();
    driver = {
      highlights,
      createHighlight: () => new FakeHighlight(),
    };
    vi.stubGlobal('NodeFilter', {
      SHOW_ELEMENT: 1,
      SHOW_TEXT: 4,
      FILTER_ACCEPT: 1,
      FILTER_REJECT: 2,
      FILTER_SKIP: 3,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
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

    const split = selectableRangesIn(doc, range);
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
    expect(selectableRangesIn(doc, range)).toEqual([]);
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
    const split = selectableRangesIn(doc, range);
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
      expect(selectableRangesIn(doc, r)).toEqual([]);
    }

    const detached = new FakeText('detached', doc);
    detached.isConnected = false;
    const dr = doc.createRange();
    dr.setStart(detached, 0);
    dr.setEnd(detached, 4);
    expect(selectableRangesIn(doc, dr)).toEqual([]);
  });

  it('tracks live selection in single cairn-quote highlight while preserving pinned quote ranges', () => {
    const doc = new FakeDocument();
    const bubble = new FakeElement('div', doc, { userSelect: 'text' });
    const t1 = new FakeText('first quote', doc);
    const t2 = new FakeText('second live', doc);
    bubble.append(t1, t2);
    doc.documentElement.append(bubble);

    const controller = createSelectionHighlightController(doc, driver);
    const stop = controller.track();
    expect(doc.documentElement.getAttribute(SELECTION_HIGHLIGHT_ATTR)).toBe('');
    expect(highlights.get(QUOTE_MARK_HIGHLIGHT)).toBeUndefined();

    const pinKey = Symbol('pin');
    const pinnedRange = doc.createRange();
    pinnedRange.setStart(t1, 0);
    pinnedRange.setEnd(t1, 5);
    controller.setPinned(pinKey, [pinnedRange]);

    const liveRange = doc.createRange();
    liveRange.setStart(t2, 0);
    liveRange.setEnd(t2, 6);
    doc.setFakeSelection([liveRange], t2, t2);

    const highlight = highlights.get(QUOTE_MARK_HIGHLIGHT);
    expect(highlight).toBeDefined();
    expect([...(highlight ?? [])].map((r) => r.toString())).toEqual(['first', 'second']);

    doc.setFakeSelection([], null, null);
    expect([...(highlight ?? [])].map((r) => r.toString())).toEqual(['first']);

    controller.clearPinned(pinKey);
    expect(highlight?.size).toBe(0);
    expect(highlights.get(QUOTE_MARK_HIGHLIGHT)).toBeUndefined();

    stop();
    expect(doc.documentElement.getAttribute(SELECTION_HIGHLIGHT_ATTR)).toBeNull();
  });

  it('skips creating or mutating highlight entries on repeated collapsed or native selections', () => {
    const doc = new FakeDocument();
    const textarea = new FakeElement('textarea', doc, { userSelect: 'text' });
    const taText = new FakeText('typing', doc);
    textarea.append(taText);
    doc.documentElement.append(textarea);

    const setSpy = vi.spyOn(highlights, 'set');
    const createSpy = vi.spyOn(driver, 'createHighlight');
    const stop = createSelectionHighlightController(doc, driver).track();

    const caret = doc.createRange();
    caret.setStart(taText, 2);
    caret.setEnd(taText, 2);
    doc.setFakeSelection([caret], taText, taText);

    const nativeRange = doc.createRange();
    nativeRange.setStart(taText, 0);
    nativeRange.setEnd(taText, 6);
    doc.setFakeSelection([nativeRange], taText, taText);

    expect(createSpy).not.toHaveBeenCalled();
    expect(setSpy).not.toHaveBeenCalled();
    expect(highlights.has(QUOTE_MARK_HIGHLIGHT)).toBe(false);
    stop();
  });

  it('selects single and multi-node text under Safari/WKWebView styles when userSelect is undefined', () => {
    const doc = new FakeDocument();
    const body = new FakeElement('body', doc, { webkitUserSelect: 'none' });
    const bubble = new FakeElement('div', doc, { webkitUserSelect: 'text' });
    const p = new FakeElement('p', doc, { webkitUserSelect: 'text' });
    const lead = new FakeText('由 ', doc);
    const pill = new FakeElement('a', doc, { webkitUserSelect: 'auto' });
    const title = new FakeText('修复胶囊', doc);
    const status = new FakeElement('span', doc, { webkitUserSelect: 'none' });
    status.append(new FakeText('执行中', doc));
    const tail = new FakeText(' 完成', doc);
    pill.append(new FakeElement('span', doc, { webkitUserSelect: 'none' }), title, status);
    p.append(lead, pill, tail);

    const codeWrap = new FakeElement('pre', doc, { userSelect: '', webkitUserSelect: 'text' });
    const codeText = new FakeText('const ok = true;', doc);
    codeWrap.append(codeText);

    const autoUnderBody = new FakeElement('span', doc, { webkitUserSelect: 'auto' });
    const chromeText = new FakeText('侧栏标签', doc);
    autoUnderBody.append(chromeText);

    const allBadge = new FakeElement('span', doc, { webkitUserSelect: 'all' });
    const allText = new FakeText('全选文本', doc);
    allBadge.append(allText);

    bubble.append(p, codeWrap, allBadge);
    body.append(bubble, autoUnderBody);
    doc.documentElement.append(body);

    const single = doc.createRange();
    single.setStart(lead, 0);
    single.setEnd(lead, 2);
    expect(selectableRangesIn(doc, single).map((r) => r.toString())).toEqual(['由 ']);

    const emptyUserSelect = doc.createRange();
    emptyUserSelect.setStart(codeText, 0);
    emptyUserSelect.setEnd(codeText, 8);
    expect(selectableRangesIn(doc, emptyUserSelect).map((r) => r.toString())).toEqual(['const ok']);

    const chromeRange = doc.createRange();
    chromeRange.setStart(chromeText, 0);
    chromeRange.setEnd(chromeText, 4);
    expect(selectableRangesIn(doc, chromeRange)).toEqual([]);

    const allRange = doc.createRange();
    allRange.setStart(allText, 0);
    allRange.setEnd(allText, 4);
    expect(selectableRangesIn(doc, allRange).map((r) => r.toString())).toEqual(['全选文本']);

    const multi = doc.createRange();
    multi.setStart(lead, 0);
    multi.setEnd(codeText, 8);
    expect(selectableRangesIn(doc, multi).map((r) => r.toString())).toEqual([
      '由 ',
      '修复胶囊',
      ' 完成',
      'const ok',
    ]);
  });

  it('tracks live selection and pinned quote marks under Safari/WKWebView styles when userSelect is undefined', () => {
    const doc = new FakeDocument();
    const body = new FakeElement('body', doc, { webkitUserSelect: 'none' });
    const bubble = new FakeElement('div', doc, { webkitUserSelect: 'text' });
    const span = new FakeElement('span', doc, { webkitUserSelect: 'auto' });
    const pinnedText = new FakeText('first quote', doc);
    const liveText = new FakeText('second live', doc);
    span.append(pinnedText, liveText);
    bubble.append(span);
    body.append(bubble);
    doc.documentElement.append(body);

    const controller = createSelectionHighlightController(doc, driver);
    const stop = controller.track();

    const pinKey = Symbol('wk-pin');
    const pinnedRange = doc.createRange();
    pinnedRange.setStart(pinnedText, 0);
    pinnedRange.setEnd(pinnedText, 5);
    controller.setPinned(pinKey, [pinnedRange]);

    const liveRange = doc.createRange();
    liveRange.setStart(liveText, 0);
    liveRange.setEnd(liveText, 6);
    doc.setFakeSelection([liveRange], liveText, liveText);

    const highlight = highlights.get(QUOTE_MARK_HIGHLIGHT);
    expect(highlight).toBeDefined();
    expect([...(highlight ?? [])].map((r) => r.toString())).toEqual(['first', 'second']);

    doc.setFakeSelection([], null, null);
    expect([...(highlight ?? [])].map((r) => r.toString())).toEqual(['first']);

    controller.clearPinned(pinKey);
    expect(highlights.get(QUOTE_MARK_HIGHLIGHT)).toBeUndefined();
    stop();
  });

  it('degrades gracefully to no-op when CSS.highlights is unavailable', () => {
    const doc = new FakeDocument();
    const unavailableDriver: HighlightDriver<FakeRange> = {
      highlights: null,
      createHighlight: () => new FakeHighlight(),
    };
    const stop = createSelectionHighlightController(doc, unavailableDriver).track();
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
    const mediaBlock = /@media\s*\(forced-colors:\s*none\)\s*\{([\s\S]*?\n  \})/.exec(appCss)?.[1];
    expect(mediaBlock).toBeDefined();
    expect(mediaBlock).toMatch(
      /html\[data-selection-highlight\]\s+::selection\s*\{[^}]*background:\s*transparent;/s,
    );
    for (const selector of [
      'html[data-selection-highlight] input::selection',
      'html[data-selection-highlight] textarea::selection',
      'html[data-selection-highlight] [contenteditable]:not([contenteditable="false"])::selection',
      'html[data-selection-highlight] .xterm::selection',
      'html[data-selection-highlight] [contenteditable]:not([contenteditable="false"]) ::selection',
      'html[data-selection-highlight] .xterm ::selection',
    ]) {
      expect(mediaBlock).toContain(selector);
    }
  });

  it('marks inline task status badges, unread dots, and status glyphs select-none', () => {
    expect(segments).toMatch(/data-slot="task-mention-status"[\s\S]*?select-none/);
    expect(segments).toMatch(/data-slot="task-mention-unread"[\s\S]*?select-none/);
    expect(statusGlyph).toMatch(/data-glyph=\{kind\}[\s\S]*?select-none/);
  });

  it('opts inline workspace file links into text selection while keeping other buttons select-none', () => {
    const fileLink = readFileSync(
      resolve(import.meta.dirname, '../src/detail/workspace-file-link.tsx'),
      'utf8',
    );
    expect(appCss).toContain('[data-inline-file-link],');
    expect(appCss).toContain('[data-inline-file-link] :is(pre, code)');
    expect(appCss).toContain('button:not([data-inline-file-link])');
    expect(appCss).toContain('[role="button"]:not([data-inline-file-link])');
    expect(fileLink).toContain('nativeButton={false}');
    expect(fileLink).toContain('data-inline-file-link');
    expect(fileLink).toContain('select-text');
  });

  it('marks attachment tiles and working typing pills explicitly select-none', () => {
    const tile = readFileSync(
      resolve(import.meta.dirname, '../src/components/composer-attachment-tile.tsx'),
      'utf8',
    );
    const liveRow = readFileSync(
      resolve(import.meta.dirname, '../src/components/chat/live-row.tsx'),
      'utf8',
    );
    expect(tile).toMatch(/data-slot="attachment-tile"[\s\S]*?select-none/);
    expect(liveRow).toMatch(/TYPING_PILL\s*=\s*['"][^'"]*select-none/);
  });

  it('forwards staged reply highlight onto the outer MessageBubble surface instead of an inner outline box', () => {
    const chatMarkdown = readFileSync(
      resolve(import.meta.dirname, '../src/detail/chat-markdown.tsx'),
      'utf8',
    );
    const messageRows = readFileSync(
      resolve(import.meta.dirname, '../src/coordinator/chief-message-rows.tsx'),
      'utf8',
    );
    expect(chatMarkdown).toContain('surface(content, run, highlighted)');
    expect(chatMarkdown).toContain('BARE_REPLY_HIGHLIGHT_CLS');
    expect(messageRows).toMatch(
      /STATIC_COORDINATOR_SURFACE\s*=\s*\([^)]*highlighted\s*=\s*false/,
    );
    expect(messageRows).toMatch(
      /ENTERING_COORDINATOR_SURFACE\s*=\s*\([^)]*highlighted\s*=\s*false/,
    );
    expect(messageRows).toContain('chatBubbleGroupMatchesQuote(group, quoted, glances)');
  });

  it('pins quote highlights via useQuoteMarks before focusing the quote textarea', () => {
    const selectionReply = readFileSync(
      resolve(import.meta.dirname, '../src/coordinator/selection-reply.tsx'),
      'utf8',
    );
    const refCallbackBlock = /const focusInput = useCallback\([\s\S]*?\}, \[\]\);/.exec(
      selectionReply,
    )?.[0];
    expect(refCallbackBlock).toBeDefined();
    expect(refCallbackBlock).not.toContain('.focus(');
    const quoteMarksIndex = selectionReply.indexOf('useQuoteMarks(marked);');
    const focusIndex = selectionReply.indexOf('inputRef.current?.focus(');
    expect(quoteMarksIndex).toBeGreaterThan(-1);
    expect(focusIndex).toBeGreaterThan(quoteMarksIndex);
  });
});

describe('chatBubbleGroupMatchesQuote', () => {
  it('matches plain prose and formatted Markdown quotes against rendered text', () => {
    const todos = new Map<string, { seq?: number; title?: string }>([
      ['todo-1', { seq: 11, title: '统一消息气泡高亮范围' }],
    ]);
    const groups = chatBubbleGroups(
      [
        '已排查 `apps/web/src/selection-highlight.ts` 并转给 [统一消息气泡高亮范围](todo:todo-1) 推进。',
        '',
        '第二段包含 [Amp](https://ampcode.com/manual) 文档与 #11 进度。',
        '',
        '```ts',
        'const ok = true;',
        '```',
      ].join('\n'),
    );
    const proseGroup = groups[0]!;
    expect(chatBubbleGroupMatchesQuote(proseGroup, '已排查')).toBe(true);
    expect(
      chatBubbleGroupMatchesQuote(
        proseGroup,
        '已排查 apps/web/src/selection-highlight.ts 并转给 统一消息气泡高亮范围 推进。',
        todos,
      ),
    ).toBe(true);
    expect(chatBubbleGroupMatchesQuote(proseGroup, 'Amp 文档与 统一消息气泡高亮范围 进度。', todos)).toBe(
      true,
    );
    expect(
      chatBubbleGroupMatchesQuote(
        proseGroup,
        '已排查 apps/web/src/selection-highlight.ts\nconst unrelated = false;',
        todos,
      ),
    ).toBe(true);
    expect(chatBubbleGroupMatchesQuote(proseGroup, '完全无关的句子', todos)).toBe(false);
    expect(chatBubbleGroupMatchesQuote(proseGroup, '   ', todos)).toBe(false);
  });

  it('expands bare #seq mentions with resolved titles and avoids matching unrelated groups', () => {
    const todos = new Map<string, { seq?: number; title?: string }>([
      ['todo-9', { seq: 9, title: '修复悬停树分支染蓝' }],
    ]);
    const groups = chatBubbleGroups(
      ['已同步到 #9 处理。', '', '```ts', 'export const unrelated = 1;', '```'].join('\n'),
    );
    const prose = groups[0]!;
    const code = groups[1]!;
    expect(chatBubbleGroupMatchesQuote(prose, '已同步到 修复悬停树分支染蓝 处理。', todos)).toBe(true);
    expect(chatBubbleGroupMatchesQuote(code, '已同步到 修复悬停树分支染蓝 处理。', todos)).toBe(false);
  });
});
