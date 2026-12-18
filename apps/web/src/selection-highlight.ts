export const QUOTE_MARK_HIGHLIGHT = 'cairn-quote';
export const SELECTION_HIGHLIGHT_ATTR = 'data-selection-highlight';

const NATIVE_SELECTION_SELECTOR =
  'input, textarea, [contenteditable]:not([contenteditable="false"]), .textLayer, .xterm';
const SKIP_SUBTREE_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);

export interface SelectableComputedStyle {
  readonly userSelect?: string;
  readonly webkitUserSelect?: string;
}

export interface SelectableView {
  getComputedStyle(el: SelectableElement): SelectableComputedStyle;
}

export interface SelectableNode {
  readonly nodeType: number;
  readonly parentElement: SelectableElement | null;
  readonly isConnected: boolean;
  readonly ownerDocument: { readonly defaultView: SelectableView | null } | null;
}

export interface SelectableText extends SelectableNode {
  readonly length: number;
}

export interface SelectableElement extends SelectableNode {
  readonly tagName: string;
  matches(selector: string): boolean;
  closest(selector: string): SelectableElement | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
}

export interface SelectableRange {
  readonly collapsed: boolean;
  readonly startContainer: SelectableNode;
  readonly startOffset: number;
  readonly endContainer: SelectableNode;
  readonly endOffset: number;
  readonly commonAncestorContainer: SelectableNode;
  setStart(node: SelectableNode, offset: number): void;
  setEnd(node: SelectableNode, offset: number): void;
  intersectsNode(node: SelectableNode): boolean;
  comparePoint(node: SelectableNode, offset: number): number;
}

export interface SelectableSelection<R extends SelectableRange = SelectableRange> {
  readonly rangeCount: number;
  readonly isCollapsed: boolean;
  readonly anchorNode: SelectableNode | null;
  readonly focusNode: SelectableNode | null;
  getRangeAt(index: number): R;
}

export interface SelectableDocument<R extends SelectableRange = SelectableRange> {
  readonly documentElement: SelectableElement;
  readonly defaultView: SelectableView | null;
  createRange(): R;
  createTreeWalker(
    root: SelectableNode,
    whatToShow: number,
    filter: { acceptNode(node: SelectableNode): number },
  ): { nextNode(): SelectableNode | null };
  addEventListener(type: 'selectionchange', listener: () => void): void;
  removeEventListener(type: 'selectionchange', listener: () => void): void;
  getSelection(): SelectableSelection<R> | null;
}

export interface HighlightBag<R extends SelectableRange = SelectableRange> {
  clear(): void;
  add(range: R): unknown;
}

export interface HighlightRegistryLike<R extends SelectableRange = SelectableRange> {
  get(key: string): HighlightBag<R> | undefined;
  set(key: string, value: HighlightBag<R>): unknown;
  delete(key: string): boolean;
}

export interface HighlightDriver<R extends SelectableRange> {
  readonly highlights: HighlightRegistryLike<R> | null;
  createHighlight(): HighlightBag<R>;
}

interface HighlightStore<R extends SelectableRange> {
  live: R[];
  pinned: Map<symbol, R[]>;
}

const domStores = new WeakMap<SelectableDocument<Range>, HighlightStore<Range>>();

const domHighlightDriver: HighlightDriver<Range> = {
  get highlights() {
    if (typeof CSS === 'undefined' || !('highlights' in CSS) || typeof Highlight === 'undefined') {
      return null;
    }
    return CSS.highlights;
  },
  createHighlight() {
    return new Highlight();
  },
};

function domStoreOf(doc: SelectableDocument<Range>): HighlightStore<Range> {
  const existing = domStores.get(doc);
  if (existing !== undefined) return existing;
  const created: HighlightStore<Range> = { live: [], pinned: new Map() };
  domStores.set(doc, created);
  return created;
}

function isElementNode(node: SelectableNode | null): node is SelectableElement {
  return node !== null && node.nodeType === 1 && 'tagName' in node;
}

function isTextNode(node: SelectableNode | null): node is SelectableText {
  return node !== null && node.nodeType === 3 && 'length' in node;
}

function elementOf(node: SelectableNode | null): SelectableElement | null {
  if (node === null) return null;
  return isElementNode(node) ? node : node.parentElement;
}

function isNativeSelectionTarget(node: SelectableNode | null): boolean {
  const el = elementOf(node);
  return el !== null && el.closest(NATIVE_SELECTION_SELECTOR) !== null;
}

function effectiveUserSelect(style: SelectableComputedStyle): string {
  const direct = style.userSelect;
  const webkit = style.webkitUserSelect;
  if (direct === 'none' || webkit === 'none') return 'none';
  if (direct !== undefined && direct !== '') return direct;
  return webkit ?? '';
}

function isSelectableElement(
  el: SelectableElement | null,
  cache: Map<SelectableElement, boolean>,
): boolean {
  if (el === null) return true;
  const cached = cache.get(el);
  if (cached !== undefined) return cached;
  const view = el.ownerDocument?.defaultView ?? null;
  if (view === null) return true;
  const effective = effectiveUserSelect(view.getComputedStyle(el));
  let selectable: boolean;
  if (effective === 'none') {
    selectable = false;
  } else if (effective === 'text' || effective === 'all' || effective === 'contain') {
    selectable = true;
  } else {
    selectable = isSelectableElement(el.parentElement, cache);
  }
  cache.set(el, selectable);
  return selectable;
}

function cloneSubRange<R extends SelectableRange>(
  doc: SelectableDocument<R>,
  text: SelectableText,
  start: number,
  end: number,
): R {
  const range = doc.createRange();
  range.setStart(text, start);
  range.setEnd(text, end);
  return range;
}

export function selectableRangesIn<R extends SelectableRange>(
  doc: SelectableDocument<R>,
  range: R,
): R[] {
  if (range.collapsed) return [];
  if (!range.startContainer.isConnected || !range.endContainer.isConnected) return [];
  const { startContainer, startOffset, endContainer, endOffset } = range;
  if (startContainer === endContainer && isTextNode(startContainer)) {
    if (
      startOffset >= endOffset ||
      isNativeSelectionTarget(startContainer) ||
      !isSelectableElement(startContainer.parentElement, new Map())
    ) {
      return [];
    }
    return [cloneSubRange(doc, startContainer, startOffset, endOffset)];
  }
  const root = range.commonAncestorContainer;
  if (root.nodeType === 3) return [];
  const cache = new Map<SelectableElement, boolean>();
  const out: R[] = [];
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (isElementNode(node)) {
        if (
          SKIP_SUBTREE_TAGS.has(node.tagName) ||
          node.matches(NATIVE_SELECTION_SELECTOR) ||
          !range.intersectsNode(node)
        ) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_SKIP;
      }
      return node.nodeType === 3 ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
    },
  });
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    if (!isTextNode(node)) continue;
    if (node.length === 0) continue;
    let start = 0;
    let end = node.length;
    if (node === startContainer) {
      start = startOffset;
    } else if (range.comparePoint(node, node.length) < 0) {
      continue;
    }
    if (node === endContainer) {
      end = endOffset;
    } else if (range.comparePoint(node, 0) > 0) {
      break;
    }
    if (start >= end) continue;
    if (isNativeSelectionTarget(node)) continue;
    if (!isSelectableElement(node.parentElement, cache)) continue;
    out.push(cloneSubRange(doc, node, start, end));
  }
  return out;
}

function syncHighlight<R extends SelectableRange>(
  doc: SelectableDocument<R>,
  store: HighlightStore<R>,
  driver: HighlightDriver<R>,
): void {
  if (doc.defaultView === null) return;
  const registry = driver.highlights;
  if (registry === null) return;
  const active: R[] = [];
  for (const group of store.pinned.values()) {
    for (const range of group) {
      if (range.startContainer.isConnected && range.endContainer.isConnected) {
        active.push(range);
      }
    }
  }
  for (const range of store.live) {
    if (range.startContainer.isConnected && range.endContainer.isConnected) {
      active.push(range);
    }
  }
  if (active.length === 0) {
    const existing = registry.get(QUOTE_MARK_HIGHLIGHT);
    if (existing !== undefined) {
      existing.clear();
      registry.delete(QUOTE_MARK_HIGHLIGHT);
    }
    return;
  }
  let highlight = registry.get(QUOTE_MARK_HIGHLIGHT);
  if (highlight === undefined) {
    highlight = driver.createHighlight();
    registry.set(QUOTE_MARK_HIGHLIGHT, highlight);
  }
  highlight.clear();
  for (const range of active) {
    highlight.add(range);
  }
}

function updateLiveSelection<R extends SelectableRange>(
  doc: SelectableDocument<R>,
  store: HighlightStore<R>,
  driver: HighlightDriver<R>,
): void {
  const selection = doc.getSelection();
  if (
    selection === null ||
    selection.rangeCount === 0 ||
    selection.isCollapsed ||
    (isNativeSelectionTarget(selection.anchorNode) && isNativeSelectionTarget(selection.focusNode))
  ) {
    if (store.live.length === 0) return;
    store.live = [];
    syncHighlight(doc, store, driver);
    return;
  }
  const next: R[] = [];
  for (let i = 0; i < selection.rangeCount; i += 1) {
    next.push(...selectableRangesIn(doc, selection.getRangeAt(i)));
  }
  store.live = next;
  syncHighlight(doc, store, driver);
}

export function createSelectionHighlightController<R extends SelectableRange>(
  doc: SelectableDocument<R>,
  driver: HighlightDriver<R>,
  store: HighlightStore<R> = { live: [], pinned: new Map() },
) {
  return {
    setPinned(key: symbol, ranges: readonly R[]) {
      const resolved = ranges.flatMap((range) => selectableRangesIn(doc, range));
      if (resolved.length === 0) {
        if (!store.pinned.delete(key)) return;
      } else {
        store.pinned.set(key, resolved);
      }
      syncHighlight(doc, store, driver);
    },
    clearPinned(key: symbol) {
      if (!store.pinned.delete(key)) return;
      syncHighlight(doc, store, driver);
    },
    track() {
      if (doc.defaultView === null || driver.highlights === null) return () => {};
      doc.documentElement.setAttribute(SELECTION_HIGHLIGHT_ATTR, '');
      const onSelectionChange = () => updateLiveSelection(doc, store, driver);
      doc.addEventListener('selectionchange', onSelectionChange);
      updateLiveSelection(doc, store, driver);
      return () => {
        doc.removeEventListener('selectionchange', onSelectionChange);
        store.live = [];
        syncHighlight(doc, store, driver);
        doc.documentElement.removeAttribute(SELECTION_HIGHLIGHT_ATTR);
      };
    },
  };
}

export function setPinnedHighlightRanges(
  doc: Document,
  key: symbol,
  ranges: readonly Range[],
): void {
  createSelectionHighlightController(doc, domHighlightDriver, domStoreOf(doc)).setPinned(
    key,
    ranges,
  );
}

export function clearPinnedHighlightRanges(doc: Document, key: symbol): void {
  createSelectionHighlightController(doc, domHighlightDriver, domStoreOf(doc)).clearPinned(key);
}

export function trackSelectionHighlight(doc: Document = document): () => void {
  return createSelectionHighlightController(doc, domHighlightDriver, domStoreOf(doc)).track();
}
