import {
  defaultRangeExtractor,
  type Range,
  type Rect,
  useVirtualizer,
  type VirtualItem,
} from '@tanstack/react-virtual';
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { useReaderLeft, useSetReaderLeft } from '../chief/reader-follow.js';
import { FOLLOW_THRESHOLD } from '../components/chat/jump-to-latest.js';
import {
  useMessageScroller,
  useMessageScrollerScrollable,
} from '../components/ui/message-scroller.js';
import { safeSessionStorage } from '../safe-storage.js';

const ESTIMATED_ROW_HEIGHT = 120;
const OVERSCAN = 4;

const NO_PINS: readonly number[] = [];

function keepMounted(range: Range, pinned: readonly number[]): number[] {
  const kept = new Set(defaultRangeExtractor(range));
  const newest = range.count - 1;
  if (newest >= 0) kept.add(newest);
  for (const index of pinned) if (index >= 0 && index < range.count) kept.add(index);
  return [...kept].sort((a, b) => a - b);
}

interface StreamSnapshot {
  items: VirtualItem[];
  rect: Rect | null;
  scrollMargin: number;
  scrollTop?: number;
  atBottom?: boolean;
}

const snapshots = new Map<string, StreamSnapshot>();
const STORED_ROWS = 200;
const storageKey = (cacheKey: string) => `cairn.chief-stream.${cacheKey}`;

function readSnapshot(cacheKey: string): StreamSnapshot | undefined {
  const cached = snapshots.get(cacheKey);
  if (cached !== undefined || cacheKey === '') return cached;
  try {
    const raw = safeSessionStorage()?.getItem(storageKey(cacheKey));
    return raw == null ? undefined : (JSON.parse(raw) as StreamSnapshot);
  } catch {
    return undefined;
  }
}

function saveSnapshot(cacheKey: string, snapshot: StreamSnapshot): void {
  snapshots.set(cacheKey, snapshot);
  if (cacheKey === '') return;
  try {
    safeSessionStorage()?.setItem(
      storageKey(cacheKey),
      JSON.stringify({ ...snapshot, items: snapshot.items.slice(-STORED_ROWS) }),
    );
  } catch (error) {
    console.debug('cairn: recoverable operation failed', error);
  }
}

const scrollViewportOf = (list: HTMLElement | null): HTMLElement | null =>
  list?.closest<HTMLElement>('[data-slot="message-scroller-viewport"]') ?? null;

export function VirtualStream({
  cacheKey,
  keys,
  pinned = NO_PINS,
  focusIndex = null,
  renderRow,
}: {
  cacheKey: string;
  keys: readonly (string | number)[];
  pinned?: readonly number[];
  focusIndex?: number | null;
  renderRow: (index: number) => ReactNode;
}) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const [restored] = useState(() => readSnapshot(cacheKey));
  const [scrollMargin, setScrollMargin] = useState(restored?.scrollMargin ?? 0);
  const { end } = useMessageScrollerScrollable();
  const { scrollToEnd } = useMessageScroller();
  const readerLeft = useReaderLeft();
  const setReaderLeft = useSetReaderLeft();
  const restoreScrollTop =
    focusIndex === null && restored?.atBottom === false && typeof restored.scrollTop === 'number'
      ? restored.scrollTop
      : null;
  const virtualizer = useVirtualizer({
    count: keys.length,
    getScrollElement: () => scrollViewportOf(listRef.current),
    estimateSize: () => ESTIMATED_ROW_HEIGHT,
    getItemKey: (index) => keys[index] ?? index,
    overscan: OVERSCAN,
    rangeExtractor: useCallback((range: Range) => keepMounted(range, pinned), [pinned]),
    anchorTo: 'end',
    initialOffset:
      focusIndex !== null
        ? focusIndex * ESTIMATED_ROW_HEIGHT
        : (restoreScrollTop ?? Number.MAX_SAFE_INTEGER),
    initialMeasurementsCache: restored?.items ?? [],
    ...(restored?.rect != null ? { initialRect: restored.rect } : {}),
    scrollEndThreshold: readerLeft || restoreScrollTop !== null ? -1 : FOLLOW_THRESHOLD,
    scrollMargin,
  });
  const measureNewestRow = useCallback(
    (node: HTMLDivElement | null) => {
      virtualizer.measureElement(node);
      if (node === null) return;
      const index = virtualizer.indexFromElement(node);
      const height = node.offsetHeight;
      // The virtualizer's resize callback calls React's flushSync. Running it
      // from a commit-phase ref makes React warn, so resize in the following
      // microtask: still before paint, but outside the render commit.
      queueMicrotask(() => {
        if (node.isConnected) virtualizer.resizeItem(index, height);
      });
    },
    [virtualizer],
  );
  const totalSize = virtualizer.getTotalSize();
  useLayoutEffect(() => {
    if (focusIndex === null && !end && !readerLeft) scrollToEnd();
  }, [focusIndex, end, readerLeft, scrollToEnd, keys.length, totalSize]);
  useLayoutEffect(() => {
    const list = listRef.current;
    const viewport = scrollViewportOf(list);
    if (list === null || viewport === null) return;
    const top = Math.round(
      list.getBoundingClientRect().top - viewport.getBoundingClientRect().top + viewport.scrollTop,
    );
    if (top !== scrollMargin) setScrollMargin(top);
  }, [scrollMargin, keys.length === 0]);
  const mountedRef = useRef(false);
  const restoredScrollRef = useRef(restoreScrollTop);
  useLayoutEffect(() => {
    const first = !mountedRef.current;
    mountedRef.current = true;
    if (focusIndex !== null) {
      virtualizer.scrollToIndex(focusIndex, { align: 'center', behavior: 'auto' });
      return;
    }
    if (!first) return;
    const viewport = scrollViewportOf(listRef.current);
    if (viewport === null) return;
    const targetTop = restoredScrollRef.current;
    if (targetTop !== null) {
      flushSync(() => setReaderLeft(true));
      viewport.scrollTop = targetTop;
      let cancelled = false;
      let frames = 0;
      const onUserInput = () => {
        cancelled = true;
      };
      viewport.addEventListener('wheel', onUserInput, { once: true, passive: true });
      viewport.addEventListener('pointerdown', onUserInput, { once: true, passive: true });
      const settle = () => {
        if (cancelled) return;
        viewport.scrollTop = targetTop;
        frames += 1;
        if (frames < 3) requestAnimationFrame(settle);
      };
      requestAnimationFrame(settle);
      return () => {
        cancelled = true;
        viewport.removeEventListener('wheel', onUserInput);
        viewport.removeEventListener('pointerdown', onUserInput);
      };
    }
    viewport.scrollTop = viewport.scrollHeight;
    return undefined;
  }, [focusIndex, setReaderLeft, virtualizer]);
  useEffect(() => {
    const viewport = scrollViewportOf(listRef.current);
    const persist = () => {
      const vp = scrollViewportOf(listRef.current);
      const scrollTop = vp?.scrollTop;
      const atBottom =
        vp == null ? true : vp.scrollHeight - vp.scrollTop - vp.clientHeight <= FOLLOW_THRESHOLD;
      saveSnapshot(cacheKey, {
        items: virtualizer.takeSnapshot(),
        rect: virtualizer.scrollRect,
        scrollMargin: virtualizer.options.scrollMargin,
        ...(scrollTop !== undefined ? { scrollTop } : {}),
        atBottom,
      });
    };
    let timer = 0;
    const onScroll = () => {
      if (timer !== 0) return;
      timer = window.setTimeout(() => {
        timer = 0;
        persist();
      }, 150);
    };
    viewport?.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('pagehide', persist);
    return () => {
      if (timer !== 0) window.clearTimeout(timer);
      viewport?.removeEventListener('scroll', onScroll);
      window.removeEventListener('pagehide', persist);
      persist();
    };
  }, [cacheKey, virtualizer]);
  return (
    <div
      ref={listRef}
      data-testid="chief-virtual-rows"
      className="relative w-full shrink-0"
      style={{ height: totalSize, contain: 'layout style' }}
    >
      {virtualizer.getVirtualItems().map((item) => (
        <div
          key={item.key}
          data-index={item.index}
          ref={item.index === keys.length - 1 ? measureNewestRow : virtualizer.measureElement}
          className="absolute top-0 left-0 flex w-full min-w-0 flex-col hover:z-10 focus-within:z-10 has-[[aria-expanded=true]]:z-10"
          style={{
            transform: `translate3d(0, ${item.start - scrollMargin}px, 0)`,
          }}
        >
          {renderRow(item.index)}
        </div>
      ))}
    </div>
  );
}
