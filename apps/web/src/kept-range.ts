export const STREAM_ROW_ATTR = 'data-stream-row';

interface RowPoint {
  row: string;
  index: number;
  offset: number;
}

export interface SelectionPoints {
  anchorNode: Node;
  anchorOffset: number;
  focusNode: Node;
  focusOffset: number;
}

function rowOf(node: Node): HTMLElement | null {
  const element = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  return element?.closest<HTMLElement>(`[${STREAM_ROW_ATTR}]`) ?? null;
}

function rowIndex(row: Element): number {
  return Number(row.getAttribute('data-item-index') ?? Number.NaN);
}

function rowByKey(list: Element, key: string): Element | null {
  for (const child of list.children) {
    if (child.getAttribute(STREAM_ROW_ATTR) === key) return child;
  }
  return null;
}

function textOffsetIn(row: Element, node: Node, offset: number): number {
  const probe = row.ownerDocument.createRange();
  probe.setStart(row, 0);
  probe.setEnd(node, offset);
  return probe.toString().length;
}

function nodeAtTextOffset(row: Element, offset: number): [Node, number] {
  const walker = row.ownerDocument.createTreeWalker(row, NodeFilter.SHOW_TEXT);
  let remaining = offset;
  let last: Text | null = null;
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const text = node as Text;
    if (remaining <= text.length) return [text, remaining];
    remaining -= text.length;
    last = text;
  }
  return last === null ? [row, row.childNodes.length] : [last, last.length];
}

function pointIn(row: Element, node: Node, offset: number): RowPoint {
  return {
    row: row.getAttribute(STREAM_ROW_ATTR) ?? '',
    index: rowIndex(row),
    offset: textOffsetIn(row, node, offset),
  };
}

function precedes(a: Node, aOffset: number, b: Node, bOffset: number): boolean {
  if (a === b) return aOffset <= bOffset;
  return (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
}

function samePoints(a: SelectionPoints | null, b: SelectionPoints | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.anchorNode === b.anchorNode &&
    a.anchorOffset === b.anchorOffset &&
    a.focusNode === b.focusNode &&
    a.focusOffset === b.focusOffset
  );
}

export class KeptPoints {
  private resolved: SelectionPoints | null = null;

  private constructor(
    private readonly list: Element,
    private readonly anchor: RowPoint,
    private readonly focus: RowPoint,
    private readonly forward: boolean,
  ) {}

  static of(points: SelectionPoints): KeptPoints | null {
    const anchorRow = rowOf(points.anchorNode);
    const focusRow = rowOf(points.focusNode);
    const list = anchorRow?.parentElement ?? null;
    if (anchorRow === null || focusRow === null || list === null) return null;
    if (focusRow.parentElement !== list) return null;
    const kept = new KeptPoints(
      list,
      pointIn(anchorRow, points.anchorNode, points.anchorOffset),
      pointIn(focusRow, points.focusNode, points.focusOffset),
      precedes(points.anchorNode, points.anchorOffset, points.focusNode, points.focusOffset),
    );
    kept.resolved = { ...points };
    return kept;
  }

  get anchorMounted(): boolean {
    return rowByKey(this.list, this.anchor.row) !== null;
  }

  withFocus(points: SelectionPoints): KeptPoints | null {
    const focusRow = rowOf(points.focusNode);
    if (focusRow === null || focusRow.parentElement !== this.list) return null;
    const focus = pointIn(focusRow, points.focusNode, points.focusOffset);
    const forward =
      this.anchor.index < focus.index ||
      (this.anchor.index === focus.index && this.anchor.offset <= focus.offset);
    const kept = new KeptPoints(this.list, this.anchor, focus, forward);
    kept.resolved = { ...points };
    return kept;
  }

  get scope(): Element {
    return this.list;
  }

  private edge(before: boolean): [Node, number] {
    return before ? [this.list, 0] : [this.list, this.list.childNodes.length];
  }

  private holds(node: Node, offset: number, point: RowPoint, edgeBefore: boolean): boolean {
    const mounted = rowByKey(this.list, point.row);
    if (node === this.list) return mounted === null && offset === this.edge(edgeBefore)[1];
    return node.isConnected && mounted?.contains(node) === true;
  }

  refresh(): { points: SelectionPoints | null; changed: boolean } {
    const last = this.resolved;
    if (
      last !== null &&
      this.holds(last.anchorNode, last.anchorOffset, this.anchor, this.forward) &&
      this.holds(last.focusNode, last.focusOffset, this.focus, !this.forward)
    ) {
      return { points: last, changed: false };
    }
    const next = this.resolve();
    this.resolved = next;
    return { points: next, changed: !samePoints(last, next) };
  }

  private resolve(): SelectionPoints | null {
    if (!this.list.isConnected) return null;
    const anchorRow = rowByKey(this.list, this.anchor.row);
    const focusRow = rowByKey(this.list, this.focus.row);
    if (anchorRow === null && focusRow === null) {
      const rows = [...this.list.children].map(rowIndex).filter(Number.isFinite);
      const [low, high] = this.forward
        ? [this.anchor.index, this.focus.index]
        : [this.focus.index, this.anchor.index];
      const first = Math.min(...rows);
      const last = Math.max(...rows);
      if (rows.length === 0 || high < first || low > last) {
        const [node, offset] = this.edge(rows.length === 0 || high < first);
        return { anchorNode: node, anchorOffset: offset, focusNode: node, focusOffset: offset };
      }
      const [startNode, startOffset] = this.edge(true);
      const [endNode, endOffset] = this.edge(false);
      return this.forward
        ? {
            anchorNode: startNode,
            anchorOffset: startOffset,
            focusNode: endNode,
            focusOffset: endOffset,
          }
        : {
            anchorNode: endNode,
            anchorOffset: endOffset,
            focusNode: startNode,
            focusOffset: startOffset,
          };
    }
    const [anchorNode, anchorOffset] =
      anchorRow === null
        ? this.edge(this.forward)
        : nodeAtTextOffset(anchorRow, this.anchor.offset);
    const [focusNode, focusOffset] =
      focusRow === null ? this.edge(!this.forward) : nodeAtTextOffset(focusRow, this.focus.offset);
    return { anchorNode, anchorOffset, focusNode, focusOffset };
  }
}

export class KeptRange {
  private constructor(
    private readonly kept: KeptPoints | null,
    private readonly fixed: Range,
  ) {}

  static of(range: Range): KeptRange {
    const kept = KeptPoints.of({
      anchorNode: range.startContainer,
      anchorOffset: range.startOffset,
      focusNode: range.endContainer,
      focusOffset: range.endOffset,
    });
    return new KeptRange(kept, range.cloneRange());
  }

  get scope(): Element | null {
    return this.kept?.scope ?? null;
  }

  current(): Range | null {
    if (this.kept === null) return this.fixed;
    const { points } = this.kept.refresh();
    if (points === null) return null;
    const { anchorNode, anchorOffset, focusNode, focusOffset } = points;
    if (
      this.fixed.startContainer !== anchorNode ||
      this.fixed.startOffset !== anchorOffset ||
      this.fixed.endContainer !== focusNode ||
      this.fixed.endOffset !== focusOffset
    ) {
      this.fixed.setStart(anchorNode, anchorOffset);
      this.fixed.setEnd(focusNode, focusOffset);
    }
    return this.fixed;
  }
}

export function watchKeptRanges(ranges: readonly KeptRange[], onMoved: () => void): () => void {
  const scopes = new Set(ranges.flatMap((range) => (range.scope === null ? [] : [range.scope])));
  if (scopes.size === 0) return () => {};
  let last = ranges.map((range) => snapshotOf(range.current()));
  const observer = new MutationObserver(() => {
    const next = ranges.map((range) => snapshotOf(range.current()));
    if (next.every((snap, i) => sameSnapshot(snap, last[i] ?? null))) return;
    last = next;
    onMoved();
  });
  for (const scope of scopes) observer.observe(scope, { childList: true, subtree: true });
  return () => observer.disconnect();
}

type Snapshot = readonly [Node, number, Node, number] | null;

function snapshotOf(range: Range | null): Snapshot {
  return range === null
    ? null
    : [range.startContainer, range.startOffset, range.endContainer, range.endOffset];
}

function sameSnapshot(a: Snapshot, b: Snapshot): boolean {
  if (a === null || b === null) return a === b;
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3];
}

function selectionPoints(selection: Selection): SelectionPoints | null {
  const { anchorNode, focusNode } = selection;
  if (
    selection.rangeCount === 0 ||
    selection.isCollapsed ||
    anchorNode === null ||
    focusNode === null
  ) {
    return null;
  }
  return {
    anchorNode,
    anchorOffset: selection.anchorOffset,
    focusNode,
    focusOffset: selection.focusOffset,
  };
}

function sameSelection(selection: Selection, points: SelectionPoints | null): boolean {
  if (points === null) return selection.rangeCount === 0;
  return (
    selection.anchorNode === points.anchorNode &&
    selection.anchorOffset === points.anchorOffset &&
    selection.focusNode === points.focusNode &&
    selection.focusOffset === points.focusOffset
  );
}

export function onScrollbar(event: PointerEvent): boolean {
  const element = event.target;
  if (!(element instanceof Element)) return false;
  const scrolls =
    element.scrollHeight > element.clientHeight || element.scrollWidth > element.clientWidth;
  if (!scrolls) return false;
  const rect = element.getBoundingClientRect();
  const x = event.clientX - rect.left - element.clientLeft;
  const y = event.clientY - rect.top - element.clientTop;
  return x >= element.clientWidth || y >= element.clientHeight;
}

export function keepSelectionThroughRowChanges(doc: Document = document): () => void {
  const view = doc.defaultView;
  if (view === null || typeof view.MutationObserver === 'undefined') return () => {};
  let kept: KeptPoints | null = null;
  let shown: SelectionPoints | null = null;
  let held = false;
  let fresh = true;
  const keep = (next: KeptPoints | null, points: SelectionPoints | null) => {
    observer.disconnect();
    kept = next;
    shown = next === null ? null : points;
    if (next !== null) observer.observe(next.scope, { childList: true, subtree: true });
  };
  const show = (points: SelectionPoints) => {
    const selection = doc.getSelection();
    shown = points;
    if (selection === null || sameSelection(selection, points)) return;
    selection.setBaseAndExtent(
      points.anchorNode,
      points.anchorOffset,
      points.focusNode,
      points.focusOffset,
    );
  };
  const observer = new view.MutationObserver(() => {
    if (kept === null) return;
    const { points, changed } = kept.refresh();
    if (points === null) keep(null, null);
    else if (changed && !held) show(points);
  });
  const onSelectionChange = () => {
    const selection = doc.getSelection();
    if (selection === null) return;
    if (kept !== null && sameSelection(selection, shown)) return;
    const points = selectionPoints(selection);
    if (held && !fresh && kept !== null && !kept.anchorMounted) {
      kept = (points === null ? null : kept.withFocus(points)) ?? kept;
      shown = points;
      return;
    }
    fresh = false;
    keep(points === null ? null : KeptPoints.of(points), points);
  };
  const onPointerDown = (event: PointerEvent) => {
    if (event.button !== 0 || onScrollbar(event)) return;
    held = true;
    fresh = true;
  };
  const onPointerUp = () => {
    if (!held) return;
    held = false;
    const points = kept?.refresh().points ?? null;
    if (points !== null) show(points);
  };
  doc.addEventListener('selectionchange', onSelectionChange);
  doc.addEventListener('pointerdown', onPointerDown, true);
  doc.addEventListener('pointerup', onPointerUp, true);
  doc.addEventListener('pointercancel', onPointerUp, true);
  return () => {
    doc.removeEventListener('selectionchange', onSelectionChange);
    doc.removeEventListener('pointerdown', onPointerDown, true);
    doc.removeEventListener('pointerup', onPointerUp, true);
    doc.removeEventListener('pointercancel', onPointerUp, true);
    observer.disconnect();
    kept = null;
    shown = null;
  };
}
