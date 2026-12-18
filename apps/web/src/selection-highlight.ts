export const QUOTE_MARK_HIGHLIGHT = 'cairn-quote';
export const SELECTION_HIGHLIGHT_ATTR = 'data-selection-highlight';

const NATIVE_SELECTION_SELECTOR =
  'input, textarea, [contenteditable]:not([contenteditable="false"]), .textLayer, .xterm';
const SKIP_SUBTREE_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);

interface HighlightStore {
  live: Range[];
  pinned: Map<symbol, Range[]>;
}

const stores = new WeakMap<Document, HighlightStore>();

function storeOf(doc: Document): HighlightStore {
  const existing = stores.get(doc);
  if (existing !== undefined) return existing;
  const created: HighlightStore = { live: [], pinned: new Map() };
  stores.set(doc, created);
  return created;
}

function elementOf(node: Node | null): Element | null {
  if (node === null) return null;
  return node.nodeType === 1 ? (node as Element) : node.parentElement;
}

function isNativeSelectionTarget(node: Node | null): boolean {
  const el = elementOf(node);
  return el !== null && el.closest(NATIVE_SELECTION_SELECTOR) !== null;
}

function isSelectableElement(el: Element | null, cache: Map<Element, boolean>): boolean {
  if (el === null) return true;
  const cached = cache.get(el);
  if (cached !== undefined) return cached;
  const view = el.ownerDocument.defaultView;
  if (view === null) return true;
  const style = view.getComputedStyle(el) as CSSStyleDeclaration & { webkitUserSelect?: string };
  const direct = style.userSelect;
  const webkit = style.webkitUserSelect;
  let selectable: boolean;
  if (direct === 'none' || webkit === 'none') {
    selectable = false;
  } else if (direct === 'text' || direct === 'all') {
    selectable = true;
  } else {
    selectable = isSelectableElement(el.parentElement, cache);
  }
  cache.set(el, selectable);
  return selectable;
}

function cloneSubRange(doc: Document, text: Text, start: number, end: number): Range {
  const range = doc.createRange();
  range.setStart(text, start);
  range.setEnd(text, end);
  return range;
}

export function selectableRangesFrom(range: Range): Range[] {
  if (range.collapsed) return [];
  if (!range.startContainer.isConnected || !range.endContainer.isConnected) return [];
  const doc = range.startContainer.ownerDocument;
  if (doc === null) return [];
  const { startContainer, startOffset, endContainer, endOffset } = range;
  if (startContainer === endContainer && startContainer.nodeType === 3) {
    if (
      startOffset >= endOffset ||
      isNativeSelectionTarget(startContainer) ||
      !isSelectableElement(startContainer.parentElement, new Map())
    ) {
      return [];
    }
    return [cloneSubRange(doc, startContainer as Text, startOffset, endOffset)];
  }
  const root = range.commonAncestorContainer;
  if (root.nodeType === 3) return [];
  const cache = new Map<Element, boolean>();
  const out: Range[] = [];
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (node.nodeType === 1) {
        const el = node as Element;
        if (
          SKIP_SUBTREE_TAGS.has(el.tagName) ||
          el.matches(NATIVE_SELECTION_SELECTOR) ||
          !range.intersectsNode(el)
        ) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_SKIP;
      }
      return node.nodeType === 3 ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
    },
  });
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const text = node as Text;
    if (text.length === 0) continue;
    let start = 0;
    let end = text.length;
    if (text === startContainer) {
      start = startOffset;
    } else if (range.comparePoint(text, text.length) < 0) {
      continue;
    }
    if (text === endContainer) {
      end = endOffset;
    } else if (range.comparePoint(text, 0) > 0) {
      break;
    }
    if (start >= end) continue;
    if (isNativeSelectionTarget(text)) continue;
    if (!isSelectableElement(text.parentElement, cache)) continue;
    out.push(cloneSubRange(doc, text, start, end));
  }
  return out;
}

function supportsCustomHighlights(doc: Document): boolean {
  return (
    typeof CSS !== 'undefined' &&
    'highlights' in CSS &&
    typeof Highlight !== 'undefined' &&
    doc.defaultView !== null
  );
}

function ensureQuoteHighlight(): Highlight | null {
  if (typeof CSS === 'undefined' || !('highlights' in CSS) || typeof Highlight === 'undefined') {
    return null;
  }
  const existing = CSS.highlights.get(QUOTE_MARK_HIGHLIGHT);
  if (existing !== undefined) return existing;
  const created = new Highlight();
  CSS.highlights.set(QUOTE_MARK_HIGHLIGHT, created);
  return created;
}

function syncHighlight(doc: Document, store: HighlightStore): void {
  if (!supportsCustomHighlights(doc)) return;
  const highlight = ensureQuoteHighlight();
  if (highlight === null) return;
  highlight.clear();
  for (const group of store.pinned.values()) {
    for (const range of group) {
      if (range.startContainer.isConnected && range.endContainer.isConnected) {
        highlight.add(range);
      }
    }
  }
  for (const range of store.live) {
    if (range.startContainer.isConnected && range.endContainer.isConnected) {
      highlight.add(range);
    }
  }
}

export function setPinnedHighlightRanges(
  doc: Document,
  key: symbol,
  ranges: readonly Range[],
): void {
  const store = storeOf(doc);
  const resolved = ranges.flatMap(selectableRangesFrom);
  if (resolved.length === 0) {
    store.pinned.delete(key);
  } else {
    store.pinned.set(key, resolved);
  }
  syncHighlight(doc, store);
}

export function clearPinnedHighlightRanges(doc: Document, key: symbol): void {
  const store = storeOf(doc);
  store.pinned.delete(key);
  syncHighlight(doc, store);
}

export function syncLiveSelectionHighlight(doc: Document): void {
  const store = storeOf(doc);
  const selection = doc.getSelection();
  if (selection === null || selection.rangeCount === 0 || selection.isCollapsed) {
    store.live = [];
    syncHighlight(doc, store);
    return;
  }
  if (
    isNativeSelectionTarget(selection.anchorNode) &&
    isNativeSelectionTarget(selection.focusNode)
  ) {
    store.live = [];
    syncHighlight(doc, store);
    return;
  }
  const next: Range[] = [];
  for (let i = 0; i < selection.rangeCount; i += 1) {
    next.push(...selectableRangesFrom(selection.getRangeAt(i)));
  }
  store.live = next;
  syncHighlight(doc, store);
}

export function trackSelectionHighlight(doc: Document = document): () => void {
  if (!supportsCustomHighlights(doc)) return () => {};
  doc.documentElement.setAttribute(SELECTION_HIGHLIGHT_ATTR, '');
  const onSelectionChange = () => syncLiveSelectionHighlight(doc);
  doc.addEventListener('selectionchange', onSelectionChange);
  syncLiveSelectionHighlight(doc);
  return () => {
    doc.removeEventListener('selectionchange', onSelectionChange);
    const store = storeOf(doc);
    store.live = [];
    syncHighlight(doc, store);
    doc.documentElement.removeAttribute(SELECTION_HIGHLIGHT_ATTR);
  };
}
