import { cn } from 'cn';
import {
  Children,
  Fragment,
  forwardRef,
  type HTMLAttributes,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useImperativeHandle,
  useInsertionEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { type Components, type ScrollerProps, Virtuoso, type VirtuosoHandle } from 'react-virtuoso';

export const SNAP_BOTTOM_DEADBAND_PX = 2;

const virtuosoPinnedScrollers = new WeakMap<HTMLElement, () => boolean>();

export function isVirtuosoScrollPinned(node: HTMLElement): boolean {
  return virtuosoPinnedScrollers.get(node)?.() === true;
}

export function shouldSnapToBottom(
  scrollTop: number,
  maxTop: number,
  deadband = SNAP_BOTTOM_DEADBAND_PX,
): boolean {
  return Math.abs(scrollTop - maxTop) > deadband;
}

export interface WheelUpYankGuard {
  arm: (scrollTop: number) => void;
  clear: () => void;
  filterScrollTop: (currentTop: number) => number | null;
}

export function createWheelUpYankGuard(
  windowMs = 250,
  now: () => number = () => Date.now(),
): WheelUpYankGuard {
  let active: { until: number; minTop: number } | null = null;
  return {
    arm(scrollTop) {
      const ts = now();
      active = {
        until: ts + windowMs,
        minTop:
          active !== null && ts <= active.until ? Math.min(active.minTop, scrollTop) : scrollTop,
      };
    },
    clear() {
      active = null;
    },
    filterScrollTop(currentTop) {
      if (active === null) return null;
      if (now() > active.until) {
        active = null;
        return null;
      }
      if (currentTop <= active.minTop) {
        active.minTop = currentTop;
        return null;
      }
      if (currentTop > active.minTop + 24) {
        const target = active.minTop;
        active = null;
        return target;
      }
      return null;
    },
  };
}

export type BottomSnapController = {
  snap: (scrollParent: Pick<HTMLElement, 'scrollTop' | 'scrollHeight' | 'clientHeight'>) => boolean;
  reset: () => void;
};

const SNAP_CYCLE_WINDOW_MS = 500;
const SNAP_CYCLE_HISTORY = 4;

interface SnapAttempt {
  scrollHeight: number;
  clientHeight: number;
  scrollTop: number;
  timeMs: number;
  hits: number;
}

export function createBottomSnapController(
  deadband = SNAP_BOTTOM_DEADBAND_PX,
  now: () => number = () => Date.now(),
): BottomSnapController {
  let inFlight = false;
  let clamped: { scrollHeight: number; clientHeight: number; scrollTop: number } | null = null;
  let recent: SnapAttempt[] = [];

  return {
    snap(scrollParent) {
      if (inFlight) return false;
      const sh = scrollParent.scrollHeight;
      const ch = scrollParent.clientHeight;
      const beforeTop = scrollParent.scrollTop;
      const maxTop = Math.max(0, sh - ch);
      if (!shouldSnapToBottom(beforeTop, maxTop, deadband)) {
        clamped = null;
        return false;
      }
      if (
        clamped !== null &&
        clamped.scrollHeight === sh &&
        clamped.clientHeight === ch &&
        Math.abs(clamped.scrollTop - beforeTop) <= deadband
      ) {
        return false;
      }
      const ts = now();
      recent = recent.filter((entry) => ts - entry.timeMs <= SNAP_CYCLE_WINDOW_MS);
      const match = recent.find(
        (entry) =>
          entry.scrollHeight === sh &&
          entry.clientHeight === ch &&
          Math.abs(entry.scrollTop - beforeTop) <= deadband,
      );
      if (match !== undefined) {
        match.hits += 1;
        match.timeMs = ts;
        if (match.hits >= 2) {
          return false;
        }
      } else {
        recent.push({
          scrollHeight: sh,
          clientHeight: ch,
          scrollTop: beforeTop,
          timeMs: ts,
          hits: 1,
        });
        if (recent.length > SNAP_CYCLE_HISTORY) recent.shift();
      }
      inFlight = true;
      try {
        scrollParent.scrollTop = maxTop;
        const afterTop = scrollParent.scrollTop;
        if (shouldSnapToBottom(afterTop, maxTop, deadband)) {
          clamped = {
            scrollHeight: sh,
            clientHeight: ch,
            scrollTop: afterTop,
          };
        } else {
          clamped = null;
        }
        return true;
      } finally {
        inFlight = false;
      }
    },
    reset() {
      clamped = null;
      recent = [];
    },
  };
}

export interface EarlierPages {
  loading: boolean;
  failed: boolean;
  onLoad: () => void;
}

export interface VirtuosoStreamHandle {
  scrollToIndex: (
    index: number,
    options?: { align?: 'start' | 'center' | 'end'; behavior?: 'auto' | 'smooth' },
  ) => void;
  releaseBottomPin: () => void;
  cancelPendingScrollTo: () => void;
}

export interface VirtuosoStreamProps {
  cacheKey: string;
  keys: readonly (string | number)[];
  scrollParent: HTMLElement | null;
  focusIndex?: number | null;
  earlier?: EarlierPages | undefined;
  hasEarlier?: boolean;
  initialScroll?: 'bottom' | 'top';
  followOutput?: boolean;
  suppressTailAnchor?: boolean;
  onAnchoredLayoutChange?: (() => void) | undefined;
  overscan?: number;
  defaultItemHeight?: number;
  listTestId?: string;
  listClassName?: string;
  handleRef?: RefObject<VirtuosoStreamHandle | null>;
  renderRow: (index: number) => ReactNode;
}

const BASE_FIRST_ITEM_INDEX = 100_000;
const TOP_LOAD_EDGE = 200;
const DEFAULT_ITEM_HEIGHT = 64;
const VIRTUALIZE_MIN_ROWS = 21;

interface CommittedStreamLayout {
  cacheKey: string;
  keys: readonly (string | number)[];
  firstItemIndex: number;
  followOutput: boolean;
  layoutVersion: number;
}

interface PendingAnchor {
  index: string;
  beforeTop: number;
  until: number;
  shifted: boolean;
  appendOnly: boolean;
}

interface ListContext {
  listTestId?: string | undefined;
  listClassName?: string | undefined;
  layoutVersion?: number;
  onListElement?: (el: HTMLDivElement | null) => void;
  onListLayout?: (el: HTMLDivElement) => void;
  onScrollerLayout?: (scrollerHeight: string | number) => void;
}

function areKeysEqual(
  prev: readonly (string | number)[],
  next: readonly (string | number)[],
): boolean {
  if (prev === next) return true;
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    if (prev[i] !== next[i]) return false;
  }
  return true;
}

function syncScrollerMinHeight(
  el: HTMLDivElement,
  clientHeight: number,
  allowShrink: boolean,
): number | null {
  const scroller = el.parentElement?.parentElement;
  if (scroller == null || !scroller.hasAttribute('data-virtuoso-scroller')) return null;
  const declaredHeight = Number.parseFloat(
    scroller.style.height || scroller.style.getPropertyValue('height'),
  );
  if (!Number.isFinite(declaredHeight) || declaredHeight <= 0) return null;
  const actualHeight = Math.ceil(el.getBoundingClientRect().height);
  const marginTop = Number.parseFloat(el.style.marginTop || '0');
  const occupiedHeight = actualHeight + (Number.isFinite(marginTop) ? marginTop : 0);
  const currentMin = Number.parseFloat(scroller.style.getPropertyValue('min-height'));
  const maxSafeMin = declaredHeight + Math.max(0, clientHeight - 200);
  if (el.childElementCount > 0 && actualHeight > declaredHeight) {
    scroller.style.removeProperty('max-height');
    const nextMin = Math.min(actualHeight, maxSafeMin);
    if (nextMin > declaredHeight) {
      if (currentMin !== nextMin) {
        scroller.style.setProperty('min-height', `${nextMin}px`);
      }
    } else if (Number.isFinite(currentMin) && currentMin > 0) {
      scroller.style.removeProperty('min-height');
    }
  } else {
    if (
      Number.isFinite(currentMin) &&
      currentMin > 0 &&
      (allowShrink || el.childElementCount === 0 || declaredHeight >= currentMin)
    ) {
      scroller.style.removeProperty('min-height');
    }
    const currentMax = Number.parseFloat(scroller.style.getPropertyValue('max-height'));
    const shrinkDelta = declaredHeight - occupiedHeight;
    const atBottom = el.style.paddingBottom === '' || el.style.paddingBottom === '0px';
    if (el.childElementCount > 0 && atBottom && shrinkDelta > 0 && shrinkDelta <= 128) {
      if (currentMax !== occupiedHeight) {
        scroller.style.setProperty('max-height', `${occupiedHeight}px`);
      }
    } else if (Number.isFinite(currentMax) && currentMax > 0) {
      scroller.style.removeProperty('max-height');
    }
  }
  return declaredHeight;
}

function clearScrollerHeightClamp(el: HTMLDivElement | null): void {
  const scroller = el?.parentElement?.parentElement;
  if (scroller == null || !scroller.hasAttribute('data-virtuoso-scroller')) return;
  scroller.style.removeProperty('min-height');
  scroller.style.removeProperty('max-height');
}

const VirtuosoScroller = forwardRef<HTMLDivElement, ScrollerProps & { context?: ListContext }>(
  function VirtuosoScroller({ context, ...props }, ref) {
    const onScrollerLayoutRef = useRef(context?.onScrollerLayout);
    onScrollerLayoutRef.current = context?.onScrollerLayout;
    const scrollerHeight = props.style?.height;
    useLayoutEffect(() => {
      if (scrollerHeight !== undefined) {
        onScrollerLayoutRef.current?.(scrollerHeight);
      }
    }, [scrollerHeight]);
    return <div {...props} ref={ref} />;
  },
);

const VirtuosoList = forwardRef<
  HTMLDivElement,
  HTMLAttributes<HTMLDivElement> & { context?: ListContext }
>(function VirtuosoList({ context, className, style, ...props }, ref) {
  const nodeRef = useRef<HTMLDivElement | null>(null);
  const onListElement = context?.onListElement;
  const onListElementRef = useRef(onListElement);
  onListElementRef.current = onListElement;
  const onListLayoutRef = useRef(context?.onListLayout);
  onListLayoutRef.current = context?.onListLayout;
  const prevForwardRef = useRef(ref);
  useLayoutEffect(() => {
    if (prevForwardRef.current === ref) return;
    const prev = prevForwardRef.current;
    const node = nodeRef.current;
    if (typeof prev === 'function') prev(null);
    else if (prev != null) prev.current = null;
    if (typeof ref === 'function') ref(node);
    else if (ref != null) ref.current = node;
    prevForwardRef.current = ref;
  }, [ref]);
  const paddingTop = style?.paddingTop;
  const paddingBottom = style?.paddingBottom;
  const marginTop = style?.marginTop;
  const childCount = Children.count(props.children);
  const layoutVersion = context?.layoutVersion ?? 0;
  useLayoutEffect(() => {
    if (nodeRef.current !== null) {
      onListLayoutRef.current?.(nodeRef.current);
    }
  }, [paddingTop, paddingBottom, marginTop, childCount, layoutVersion]);
  const setRef = useCallback((node: HTMLDivElement | null) => {
    nodeRef.current = node;
    const curRef = prevForwardRef.current;
    if (typeof curRef === 'function') curRef(node);
    else if (curRef != null) curRef.current = node;
    onListElementRef.current?.(node);
  }, []);
  const fallbackTestId = (props as { 'data-testid'?: string })['data-testid'];
  return (
    <div
      {...props}
      ref={setRef}
      data-testid={context?.listTestId ?? fallbackTestId}
      className={cn(
        'w-full min-w-0 [&>[data-item-index]]:flow-root',
        context?.listClassName,
        className,
      )}
      style={{ ...style, overflowAnchor: 'none', visibility: 'visible' }}
    />
  );
});

const virtuosoComponents: Components<unknown, ListContext> = {
  List: VirtuosoList,
  Scroller: VirtuosoScroller,
};

export function computeHeadShift(
  prevKeys: readonly (string | number)[],
  nextKeys: readonly (string | number)[],
): number {
  const prevIndex = new Map(prevKeys.map((key, index) => [key, index]));
  for (const [at, key] of nextKeys.entries()) {
    const from = prevIndex.get(key);
    if (from === undefined) continue;
    const following = nextKeys[at + 1];
    if (following !== undefined && from + 1 < prevKeys.length && prevKeys[from + 1] !== following) {
      return 0;
    }
    return at - from;
  }
  return 0;
}

export function resolveInitialTopMostIndex(input: {
  virtualized: boolean;
  initialScroll: 'bottom' | 'top';
  focusIndex: number | null;
  rowCount: number;
}): number | { index: number; align: 'center' | 'end' } {
  if (input.focusIndex !== null && input.focusIndex >= 0 && input.focusIndex < input.rowCount) {
    return { index: input.focusIndex, align: 'center' };
  }
  if (input.initialScroll === 'bottom' && input.virtualized && input.rowCount > 0) {
    return { index: input.rowCount - 1, align: 'end' };
  }
  return 0;
}

export function VirtuosoStream({
  cacheKey,
  keys,
  scrollParent,
  focusIndex = null,
  earlier,
  hasEarlier = false,
  initialScroll = 'bottom',
  followOutput = false,
  suppressTailAnchor = false,
  onAnchoredLayoutChange,
  overscan = 4,
  defaultItemHeight = DEFAULT_ITEM_HEIGHT,
  listTestId,
  listClassName,
  handleRef,
  renderRow,
}: VirtuosoStreamProps) {
  const virtuosoRef = useRef<VirtuosoHandle | null>(null);
  const suppressTailAnchorRef = useRef(suppressTailAnchor);
  suppressTailAnchorRef.current = suppressTailAnchor;
  const onAnchoredLayoutChangeRef = useRef(onAnchoredLayoutChange);
  onAnchoredLayoutChangeRef.current = onAnchoredLayoutChange;
  const committedLayoutRef = useRef<CommittedStreamLayout>({
    cacheKey,
    keys,
    firstItemIndex: BASE_FIRST_ITEM_INDEX,
    followOutput,
    layoutVersion: 0,
  });
  const readerGesturesRef = useRef(0);
  const pinBottomRef = useRef(
    initialScroll === 'bottom' && focusIndex === null && !suppressTailAnchor,
  );
  const settledRef = useRef(false);
  const justPinnedRef = useRef(false);
  const userLeftBottomRef = useRef(false);
  const imperativeScrollToUntilRef = useRef(0);
  const focusIndexRef = useRef(focusIndex);
  focusIndexRef.current = focusIndex;
  const rowCountRef = useRef(keys.length);
  rowCountRef.current = keys.length;
  const lastScrollTopRef = useRef<number | null>(null);
  const lastScrollHeightRef = useRef(0);
  const minObservedScrollHeightRef = useRef(0);
  const pendingHeightBounceSnapRef = useRef(false);
  const allowScrollerShrinkRef = useRef(false);
  const lastCommitSyncedHeightRef = useRef<number | null>(null);
  const snapFrameRef = useRef(0);
  const sawInitialScrollRef = useRef(false);
  const wheelUpGuardRef = useRef(createWheelUpYankGuard());
  const [initialJumpDone, setInitialJumpDone] = useState(false);
  const listElementRef = useRef<HTMLDivElement | null>(null);
  const pendingAnchorRef = useRef<PendingAnchor | null>(null);
  const virtualizedLatchRef = useRef<{ cacheKey: string; virtualized: boolean | null }>({
    cacheKey,
    virtualized: keys.length > 0 ? keys.length >= VIRTUALIZE_MIN_ROWS : null,
  });
  if (virtualizedLatchRef.current.cacheKey !== cacheKey) {
    virtualizedLatchRef.current = {
      cacheKey,
      virtualized: keys.length > 0 ? keys.length >= VIRTUALIZE_MIN_ROWS : null,
    };
  } else if (virtualizedLatchRef.current.virtualized === null && keys.length > 0) {
    virtualizedLatchRef.current.virtualized = keys.length >= VIRTUALIZE_MIN_ROWS;
  }
  const useVirtualized = virtualizedLatchRef.current.virtualized === true;

  const anchorIsLive = () =>
    pendingAnchorRef.current !== null && Date.now() <= pendingAnchorRef.current.until;

  const measureVisibleAnchor = (): { index: string; beforeTop: number } | null => {
    if (scrollParent === null || listElementRef.current === null) return null;
    const vpRect = scrollParent.getBoundingClientRect();
    const rows = listElementRef.current.querySelectorAll<HTMLElement>('[data-item-index]');
    for (const row of rows) {
      const rect = row.getBoundingClientRect();
      if (rect.bottom > vpRect.top + 4 && rect.top <= vpRect.bottom) {
        const index = row.getAttribute('data-item-index');
        return index === null ? null : { index, beforeTop: rect.top - vpRect.top };
      }
    }
    return null;
  };

  const committed = committedLayoutRef.current;
  const cacheChanged = committed.cacheKey !== cacheKey;
  const keysChanged = !cacheChanged && !areKeysEqual(committed.keys, keys);
  const headShift = keysChanged ? computeHeadShift(committed.keys, keys) : 0;
  const droppedUnderFollow = headShift < 0 && (pinBottomRef.current || suppressTailAnchor);
  const firstItemIndex =
    cacheChanged || keys.length === 0
      ? BASE_FIRST_ITEM_INDEX
      : Math.max(0, committed.firstItemIndex - (droppedUnderFollow ? 0 : headShift));
  const layoutVersion = committed.layoutVersion + (cacheChanged || keysChanged ? 1 : 0);
  const anchorHold =
    keysChanged && !pinBottomRef.current && !suppressTailAnchor
      ? headShift > 0
        ? { untilMs: 1500, appendOnly: false }
        : keys.length > 0 && settledRef.current
          ? { untilMs: 600, appendOnly: true }
          : null
      : null;
  const anchorProposal =
    anchorHold === null
      ? null
      : {
          ...anchorHold,
          measured: anchorIsLive() ? null : measureVisibleAnchor(),
          gestures: readerGesturesRef.current,
        };

  // Insertion effects run after the commit's DOM writes but before the list's ref callbacks and layout effects, which read these refs.
  useInsertionEffect(() => {
    const previous = committedLayoutRef.current;
    if (previous.cacheKey !== cacheKey) {
      pinBottomRef.current =
        initialScroll === 'bottom' && focusIndex === null && !suppressTailAnchor;
      settledRef.current = false;
      pendingAnchorRef.current = null;
      justPinnedRef.current = false;
      userLeftBottomRef.current = false;
      imperativeScrollToUntilRef.current = 0;
      lastScrollTopRef.current = null;
      lastScrollHeightRef.current = 0;
      minObservedScrollHeightRef.current = 0;
      pendingHeightBounceSnapRef.current = false;
      allowScrollerShrinkRef.current = false;
      lastCommitSyncedHeightRef.current = null;
      sawInitialScrollRef.current = false;
    } else if (!areKeysEqual(previous.keys, keys)) {
      if (anchorProposal !== null && anchorProposal.gestures === readerGesturesRef.current) {
        const live = pendingAnchorRef.current;
        if (live !== null && Date.now() <= live.until) {
          live.until = Date.now() + anchorProposal.untilMs;
          if (!anchorProposal.appendOnly) live.appendOnly = false;
        } else if (anchorProposal.measured !== null) {
          pendingAnchorRef.current = {
            ...anchorProposal.measured,
            until: Date.now() + anchorProposal.untilMs,
            shifted: false,
            appendOnly: anchorProposal.appendOnly,
          };
        }
      }
      allowScrollerShrinkRef.current = keys.length < previous.keys.length;
    }
    if (suppressTailAnchor) {
      pendingAnchorRef.current = null;
    }
    if (focusIndex !== null || suppressTailAnchor) {
      pinBottomRef.current = false;
      justPinnedRef.current = false;
      clearScrollerHeightClamp(listElementRef.current);
    } else if (
      previous.followOutput &&
      !followOutput &&
      settledRef.current &&
      snapFrameRef.current === 0
    ) {
      pinBottomRef.current = false;
      justPinnedRef.current = false;
      clearScrollerHeightClamp(listElementRef.current);
    } else if (
      !previous.followOutput &&
      followOutput &&
      initialScroll === 'bottom' &&
      !suppressTailAnchor
    ) {
      pinBottomRef.current = true;
      justPinnedRef.current = true;
      userLeftBottomRef.current = false;
      wheelUpGuardRef.current.clear();
    }
    committedLayoutRef.current = { cacheKey, keys, firstItemIndex, followOutput, layoutVersion };
  });

  const snapControllerRef = useRef(createBottomSnapController());
  const programmaticScrollRef = useRef(false);
  const programmaticFrameRef = useRef(0);

  const recordObservedScrollHeight = useCallback((sh: number) => {
    if (!pinBottomRef.current || !settledRef.current || sh <= 0) return;
    if (minObservedScrollHeightRef.current === 0 || sh < minObservedScrollHeightRef.current) {
      minObservedScrollHeightRef.current = sh;
    }
    if (
      !allowScrollerShrinkRef.current &&
      lastScrollHeightRef.current > 0 &&
      sh < lastScrollHeightRef.current
    ) {
      pendingHeightBounceSnapRef.current = true;
    }
  }, []);

  const snapToBottom = useCallback((): boolean => {
    if (scrollParent === null) return false;
    programmaticScrollRef.current = true;
    const moved = snapControllerRef.current.snap(scrollParent);
    const sh = scrollParent.scrollHeight;
    const maxTop = Math.max(0, sh - scrollParent.clientHeight);
    if (moved || !shouldSnapToBottom(scrollParent.scrollTop, maxTop)) {
      if (
        !allowScrollerShrinkRef.current &&
        lastScrollHeightRef.current > 0 &&
        sh < lastScrollHeightRef.current
      ) {
        pendingHeightBounceSnapRef.current = true;
      } else {
        pendingHeightBounceSnapRef.current = false;
      }
      lastScrollTopRef.current = scrollParent.scrollTop;
      lastScrollHeightRef.current = sh;
      minObservedScrollHeightRef.current = sh;
    }
    if (moved) {
      if (programmaticFrameRef.current === 0) {
        programmaticFrameRef.current = requestAnimationFrame(() => {
          programmaticFrameRef.current = 0;
          programmaticScrollRef.current = false;
        });
      }
    } else if (programmaticFrameRef.current === 0) {
      programmaticScrollRef.current = false;
    }
    return moved;
  }, [scrollParent]);

  const alignAnchor = useCallback(() => {
    if (scrollParent === null || listElementRef.current === null) return;
    const anchor = pendingAnchorRef.current;
    if (anchor === null) return;
    if (Date.now() > anchor.until) {
      pendingAnchorRef.current = null;
      return;
    }
    const el = listElementRef.current.querySelector<HTMLElement>(
      `[data-item-index="${anchor.index}"]`,
    );
    if (el === null) return;
    const vpTop = scrollParent.getBoundingClientRect().top;
    const afterTop = el.getBoundingClientRect().top - vpTop;
    const delta = afterTop - anchor.beforeTop;
    if (anchor.appendOnly) {
      if (delta > 300) {
        pendingAnchorRef.current = null;
        return;
      }
      if (delta < -0.5) {
        scrollParent.scrollTop += delta;
      }
      return;
    }
    if (Math.abs(delta) > 0.5) {
      scrollParent.scrollTop += delta;
      if (scrollParent.scrollTop > 50) {
        anchor.shifted = true;
      }
    }
  }, [scrollParent]);

  const scheduleSnapOrAlign = useCallback(() => {
    if (snapFrameRef.current !== 0) return;
    snapFrameRef.current = requestAnimationFrame(() => {
      snapFrameRef.current = 0;
      if (pinBottomRef.current) snapToBottom();
      else alignAnchor();
    });
  }, [snapToBottom, alignAnchor]);

  useEffect(() => {
    return () => {
      if (snapFrameRef.current !== 0) {
        cancelAnimationFrame(snapFrameRef.current);
        snapFrameRef.current = 0;
      }
      if (programmaticFrameRef.current !== 0) {
        cancelAnimationFrame(programmaticFrameRef.current);
        programmaticFrameRef.current = 0;
      }
      programmaticScrollRef.current = false;
    };
  }, [cacheKey]);

  useLayoutEffect(() => {
    if (scrollParent === null || keys.length === 0) return;
    if (pinBottomRef.current) {
      snapControllerRef.current.reset();
      if (justPinnedRef.current) {
        justPinnedRef.current = false;
        virtuosoRef.current?.scrollToIndex({
          index: keys.length - 1,
          align: 'end',
          behavior: 'auto',
        });
        snapToBottom();
      } else if (settledRef.current) {
        snapToBottom();
      }
      return;
    }
    if (suppressTailAnchor || pendingAnchorRef.current === null) return;
    alignAnchor();
    const frame = requestAnimationFrame(alignAnchor);
    return () => cancelAnimationFrame(frame);
  }, [scrollParent, keys.length, followOutput, cacheKey, snapToBottom, alignAnchor]);

  useEffect(() => {
    settledRef.current = false;
    snapControllerRef.current.reset();
    wheelUpGuardRef.current.clear();
    sawInitialScrollRef.current = false;
    setInitialJumpDone(false);
  }, [cacheKey]);

  const earlierRef = useRef(earlier);
  earlierRef.current = earlier;
  const hasEarlierRef = useRef(hasEarlier);
  hasEarlierRef.current = hasEarlier;

  const maybeLoadEarlier = useCallback((byUser: boolean) => {
    const current = earlierRef.current;
    if (!hasEarlierRef.current || current === undefined || current.loading) return;
    if (current.failed && !byUser) return;
    current.onLoad();
  }, []);

  const hasRows = keys.length > 0;

  const needsInitialVirtuosoSettle =
    useVirtualized && initialScroll === 'bottom' && focusIndex === null;

  useEffect(() => {
    if (scrollParent === null || !hasRows || settledRef.current) return;
    const settleFrames = needsInitialVirtuosoSettle ? 5 : 2;
    let remaining = settleFrames;
    let yieldBudget = 1;
    let extra = 0;
    let prevSh = 0;
    let frameId = 0;
    const step = () => {
      if (sawInitialScrollRef.current && yieldBudget > 0) {
        sawInitialScrollRef.current = false;
        yieldBudget -= 1;
        frameId = requestAnimationFrame(step);
        return;
      }
      sawInitialScrollRef.current = false;
      const moved = pinBottomRef.current ? snapToBottom() : false;
      const sh = scrollParent.scrollHeight;
      const maxTop = Math.max(0, sh - scrollParent.clientHeight);
      const needsMore =
        pinBottomRef.current &&
        (moved ||
          (prevSh > 0 && sh !== prevSh) ||
          shouldSnapToBottom(scrollParent.scrollTop, maxTop));
      prevSh = sh;
      if (remaining > 1) {
        remaining -= 1;
        frameId = requestAnimationFrame(step);
        return;
      }
      remaining = 0;
      if (needsMore && extra < 12) {
        extra += 1;
        frameId = requestAnimationFrame(step);
        return;
      }
      frameId = 0;
      lastScrollTopRef.current = scrollParent.scrollTop;
      lastScrollHeightRef.current = sh;
      minObservedScrollHeightRef.current = sh;
      settledRef.current = true;
      setInitialJumpDone(true);
      const curEarlier = earlierRef.current;
      if (
        hasEarlierRef.current &&
        curEarlier != null &&
        !curEarlier.loading &&
        !curEarlier.failed
      ) {
        if (
          (listElementRef.current?.childElementCount ?? 0) > 0 &&
          sh <= scrollParent.clientHeight
        ) {
          maybeLoadEarlier(false);
        }
      }
    };
    frameId = requestAnimationFrame(step);
    return () => {
      if (frameId !== 0) cancelAnimationFrame(frameId);
    };
  }, [scrollParent, hasRows, cacheKey, needsInitialVirtuosoSettle, snapToBottom, maybeLoadEarlier]);

  const resizeObserverRef = useRef<ResizeObserver | null>(null);
  const observedTargetsRef = useRef<{
    el: HTMLDivElement;
    scrollParent: HTMLElement | null;
  } | null>(null);
  const attachResizeObserver = useCallback(
    (el: HTMLDivElement | null) => {
      if (
        el !== null &&
        resizeObserverRef.current !== null &&
        observedTargetsRef.current?.el === el &&
        observedTargetsRef.current.scrollParent === scrollParent
      ) {
        return;
      }
      resizeObserverRef.current?.disconnect();
      resizeObserverRef.current = null;
      observedTargetsRef.current = null;
      if (el === null || typeof ResizeObserver === 'undefined') return;
      const observer = new ResizeObserver(() => {
        if (pinBottomRef.current) {
          if (settledRef.current) {
            if (scrollParent !== null) {
              recordObservedScrollHeight(scrollParent.scrollHeight);
              syncScrollerMinHeight(el, scrollParent.clientHeight, allowScrollerShrinkRef.current);
            }
            snapToBottom();
          }
          return;
        }
        if (suppressTailAnchorRef.current) {
          onAnchoredLayoutChangeRef.current?.();
          return;
        }
        scheduleSnapOrAlign();
      });
      observer.observe(el);
      if (scrollParent !== null) observer.observe(scrollParent);
      resizeObserverRef.current = observer;
      observedTargetsRef.current = { el, scrollParent };
    },
    [scrollParent, scheduleSnapOrAlign, snapToBottom, recordObservedScrollHeight],
  );

  const handleListElement = useCallback(
    (el: HTMLDivElement | null) => {
      listElementRef.current = el;
      attachResizeObserver(el);
      if (el !== null && pinBottomRef.current && settledRef.current && scrollParent !== null) {
        recordObservedScrollHeight(scrollParent.scrollHeight);
        syncScrollerMinHeight(el, scrollParent.clientHeight, allowScrollerShrinkRef.current);
        snapToBottom();
      }
    },
    [attachResizeObserver, scrollParent, snapToBottom, recordObservedScrollHeight],
  );

  const handleListLayout = useCallback(
    (el: HTMLDivElement) => {
      if (!pinBottomRef.current) {
        if (suppressTailAnchorRef.current) onAnchoredLayoutChangeRef.current?.();
        return;
      }
      if (!settledRef.current || scrollParent === null) return;
      recordObservedScrollHeight(scrollParent.scrollHeight);
      const declaredHeight = syncScrollerMinHeight(
        el,
        scrollParent.clientHeight,
        allowScrollerShrinkRef.current,
      );
      if (declaredHeight !== null) {
        lastCommitSyncedHeightRef.current = declaredHeight;
        queueMicrotask(() => {
          lastCommitSyncedHeightRef.current = null;
        });
      }
      snapToBottom();
    },
    [scrollParent, snapToBottom, recordObservedScrollHeight],
  );

  const handleScrollerLayout = useCallback(
    (scrollerHeight: string | number) => {
      if (!pinBottomRef.current) {
        if (suppressTailAnchorRef.current) onAnchoredLayoutChangeRef.current?.();
        return;
      }
      if (listElementRef.current === null || !settledRef.current || scrollParent === null) {
        return;
      }
      const parsed =
        typeof scrollerHeight === 'number' ? scrollerHeight : Number.parseFloat(scrollerHeight);
      if (Number.isFinite(parsed) && parsed === lastCommitSyncedHeightRef.current) {
        return;
      }
      recordObservedScrollHeight(scrollParent.scrollHeight);
      syncScrollerMinHeight(
        listElementRef.current,
        scrollParent.clientHeight,
        allowScrollerShrinkRef.current,
      );
      snapToBottom();
    },
    [scrollParent, snapToBottom, recordObservedScrollHeight],
  );

  useEffect(() => {
    attachResizeObserver(listElementRef.current);
  }, [attachResizeObserver]);

  useEffect(
    () => () => {
      resizeObserverRef.current?.disconnect();
      resizeObserverRef.current = null;
      observedTargetsRef.current = null;
    },
    [],
  );

  useEffect(() => {
    if (scrollParent === null || initialScroll !== 'bottom') return;
    const readPinned = () => pinBottomRef.current;
    virtuosoPinnedScrollers.set(scrollParent, readPinned);
    const onWheel = (event: WheelEvent) => {
      readerGesturesRef.current += 1;
      pendingAnchorRef.current = null;
      lastScrollTopRef.current = scrollParent.scrollTop;
      if (event.deltaY < 0) {
        pinBottomRef.current = false;
        userLeftBottomRef.current = true;
        settledRef.current = true;
        clearScrollerHeightClamp(listElementRef.current);
        wheelUpGuardRef.current.arm(scrollParent.scrollTop);
        setInitialJumpDone(true);
      } else if (event.deltaY > 0) {
        wheelUpGuardRef.current.clear();
      }
    };
    const onTouchMove = () => {
      readerGesturesRef.current += 1;
      pendingAnchorRef.current = null;
      pinBottomRef.current = false;
      userLeftBottomRef.current = true;
      settledRef.current = true;
      clearScrollerHeightClamp(listElementRef.current);
      setInitialJumpDone(true);
    };
    const onScroll = () => {
      if (programmaticScrollRef.current && pinBottomRef.current) {
        const sh = scrollParent.scrollHeight;
        lastScrollTopRef.current = scrollParent.scrollTop;
        lastScrollHeightRef.current = sh;
        minObservedScrollHeightRef.current = sh;
        pendingHeightBounceSnapRef.current = false;
        return;
      }
      if (!settledRef.current && pinBottomRef.current) {
        sawInitialScrollRef.current = true;
        lastScrollTopRef.current = scrollParent.scrollTop;
        return;
      }
      if (!pinBottomRef.current) {
        const restoredTop = wheelUpGuardRef.current.filterScrollTop(scrollParent.scrollTop);
        if (restoredTop !== null) {
          scrollParent.scrollTop = restoredTop;
          lastScrollTopRef.current = restoredTop;
          return;
        }
      } else {
        wheelUpGuardRef.current.clear();
      }
      const currentTop = scrollParent.scrollTop;
      const prevTop = lastScrollTopRef.current;
      lastScrollTopRef.current = currentTop;
      if (pendingAnchorRef.current?.shifted && currentTop <= 1) {
        pendingAnchorRef.current = null;
      }
      if (pendingAnchorRef.current?.appendOnly && prevTop !== null && currentTop < prevTop - 300) {
        pendingAnchorRef.current = null;
      }
      if (
        !pinBottomRef.current &&
        !suppressTailAnchorRef.current &&
        pendingAnchorRef.current !== null
      ) {
        alignAnchor();
      }
      const needsScrollUpCheck =
        settledRef.current &&
        pinBottomRef.current &&
        snapFrameRef.current === 0 &&
        (prevTop === null || currentTop < prevTop - 4);
      const checkBounceRecover =
        settledRef.current &&
        pinBottomRef.current &&
        snapFrameRef.current === 0 &&
        pendingHeightBounceSnapRef.current;
      const needsTopLoadCheck = settledRef.current && currentTop <= TOP_LOAD_EDGE;
      if (!needsScrollUpCheck && !checkBounceRecover && !needsTopLoadCheck) return;
      const currentHeight = scrollParent.scrollHeight;
      const prevHeight = lastScrollHeightRef.current;
      const minObserved = minObservedScrollHeightRef.current;
      const effectiveMinHeight =
        minObserved > 0 ? Math.min(currentHeight, minObserved) : currentHeight;
      lastScrollHeightRef.current = currentHeight;
      minObservedScrollHeightRef.current = currentHeight;
      if (needsScrollUpCheck || checkBounceRecover) {
        const shrink = prevHeight > 0 ? Math.max(0, prevHeight - effectiveMinHeight) : 0;
        const maxTop = Math.max(0, currentHeight - scrollParent.clientHeight);
        const gap = currentHeight - currentTop - scrollParent.clientHeight;
        if (needsScrollUpCheck) {
          const userScrollUpDist = prevTop === null ? gap : prevTop - currentTop - shrink;
          if (userScrollUpDist > 48 && gap > 48) {
            pendingHeightBounceSnapRef.current = false;
            pinBottomRef.current = false;
            userLeftBottomRef.current = true;
            clearScrollerHeightClamp(listElementRef.current);
          }
        }
        if (
          pinBottomRef.current &&
          (shrink > 0 || checkBounceRecover || needsScrollUpCheck) &&
          shouldSnapToBottom(currentTop, maxTop)
        ) {
          snapToBottom();
        } else if (pinBottomRef.current && !shouldSnapToBottom(currentTop, maxTop)) {
          pendingHeightBounceSnapRef.current = false;
        }
      }
      if (
        needsTopLoadCheck &&
        (!pinBottomRef.current || currentHeight <= scrollParent.clientHeight)
      ) {
        maybeLoadEarlier(false);
      }
    };
    const prevScrollToDesc = Object.getOwnPropertyDescriptor(scrollParent, 'scrollTo');
    const baseScrollTo = scrollParent.scrollTo.bind(scrollParent);
    const guardedScrollTo = (options?: ScrollToOptions | number, y?: number) => {
      const top = typeof options === 'number' ? y : options?.top;
      const behavior =
        typeof options === 'object' && options !== null ? options.behavior : undefined;
      if (
        !pinBottomRef.current &&
        (userLeftBottomRef.current || suppressTailAnchorRef.current) &&
        focusIndexRef.current === null &&
        behavior !== 'instant' &&
        Date.now() > imperativeScrollToUntilRef.current
      ) {
        return;
      }
      if (
        pinBottomRef.current &&
        !settledRef.current &&
        typeof top === 'number' &&
        Number.isFinite(top) &&
        top < scrollParent.scrollTop - 20
      ) {
        return;
      }
      if (
        pinBottomRef.current &&
        settledRef.current &&
        typeof top === 'number' &&
        Number.isFinite(top)
      ) {
        const maxTop = Math.max(0, scrollParent.scrollHeight - scrollParent.clientHeight);
        if (top < maxTop - SNAP_BOTTOM_DEADBAND_PX) {
          snapToBottom();
          return;
        }
      }
      wheelUpGuardRef.current.clear();
      if (typeof options === 'number') {
        baseScrollTo(options, y ?? 0);
      } else {
        baseScrollTo(options);
      }
    };
    Object.defineProperty(scrollParent, 'scrollTo', {
      value: guardedScrollTo,
      configurable: true,
      writable: true,
    });
    const prevScrollByDesc = Object.getOwnPropertyDescriptor(scrollParent, 'scrollBy');
    const baseScrollBy =
      typeof scrollParent.scrollBy === 'function'
        ? scrollParent.scrollBy.bind(scrollParent)
        : undefined;
    if (baseScrollBy !== undefined) {
      const guardedScrollBy = (options?: ScrollToOptions | number, y?: number) => {
        if (
          !pinBottomRef.current &&
          suppressTailAnchorRef.current &&
          focusIndexRef.current === null &&
          Date.now() > imperativeScrollToUntilRef.current
        ) {
          onAnchoredLayoutChangeRef.current?.();
          return;
        }
        if (typeof options === 'number') {
          baseScrollBy(options, y ?? 0);
        } else {
          baseScrollBy(options);
        }
      };
      Object.defineProperty(scrollParent, 'scrollBy', {
        value: guardedScrollBy,
        configurable: true,
        writable: true,
      });
    }
    scrollParent.addEventListener('wheel', onWheel, { passive: true });
    scrollParent.addEventListener('touchmove', onTouchMove, { passive: true });
    scrollParent.addEventListener('scroll', onScroll, { capture: true, passive: true });
    return () => {
      if (virtuosoPinnedScrollers.get(scrollParent) === readPinned) {
        virtuosoPinnedScrollers.delete(scrollParent);
      }
      if (prevScrollToDesc !== undefined) {
        Object.defineProperty(scrollParent, 'scrollTo', prevScrollToDesc);
      } else {
        Reflect.deleteProperty(scrollParent, 'scrollTo');
      }
      if (baseScrollBy !== undefined) {
        if (prevScrollByDesc !== undefined) {
          Object.defineProperty(scrollParent, 'scrollBy', prevScrollByDesc);
        } else {
          Reflect.deleteProperty(scrollParent, 'scrollBy');
        }
      }
      scrollParent.removeEventListener('wheel', onWheel);
      scrollParent.removeEventListener('touchmove', onTouchMove);
      scrollParent.removeEventListener('scroll', onScroll, { capture: true });
    };
  }, [
    scrollParent,
    initialScroll,
    maybeLoadEarlier,
    alignAnchor,
    scheduleSnapOrAlign,
    snapToBottom,
  ]);

  useImperativeHandle(
    handleRef,
    () => ({
      scrollToIndex: (index, options) => {
        if (index < 0 || index >= committedLayoutRef.current.keys.length) return;
        pendingAnchorRef.current = null;
        imperativeScrollToUntilRef.current = Date.now() + 1500;
        userLeftBottomRef.current = false;
        wheelUpGuardRef.current.clear();
        virtuosoRef.current?.scrollToIndex({
          index,
          align: options?.align ?? 'center',
          behavior: options?.behavior ?? 'auto',
        });
      },
      releaseBottomPin: () => {
        pinBottomRef.current = false;
        justPinnedRef.current = false;
        settledRef.current = true;
        userLeftBottomRef.current = false;
        pendingAnchorRef.current = null;
        imperativeScrollToUntilRef.current = 0;
        wheelUpGuardRef.current.clear();
        if (snapFrameRef.current !== 0) {
          cancelAnimationFrame(snapFrameRef.current);
          snapFrameRef.current = 0;
        }
        clearScrollerHeightClamp(listElementRef.current);
        setInitialJumpDone(true);
      },
      cancelPendingScrollTo: () => {
        imperativeScrollToUntilRef.current = 0;
        pendingAnchorRef.current = null;
      },
    }),
    [],
  );

  useEffect(() => {
    if (
      !settledRef.current ||
      scrollParent === null ||
      !hasEarlier ||
      earlier == null ||
      earlier.loading ||
      earlier.failed
    ) {
      return;
    }
    const fits =
      (listElementRef.current?.childElementCount ?? 0) > 0 &&
      scrollParent.scrollHeight <= scrollParent.clientHeight;
    if (fits) {
      maybeLoadEarlier(false);
    }
  }, [scrollParent, hasEarlier, earlier, keys.length, maybeLoadEarlier]);

  useEffect(() => {
    if (scrollParent === null || !hasEarlier) return;
    const onUserScroll = () => {
      if (scrollParent.scrollTop <= TOP_LOAD_EDGE) {
        maybeLoadEarlier(true);
      }
    };
    scrollParent.addEventListener('wheel', onUserScroll, { passive: true });
    scrollParent.addEventListener('touchmove', onUserScroll, { passive: true });
    return () => {
      scrollParent.removeEventListener('wheel', onUserScroll);
      scrollParent.removeEventListener('touchmove', onUserScroll);
    };
  }, [scrollParent, hasEarlier, maybeLoadEarlier]);

  const initialTopMostItemIndex = useMemo(
    () =>
      resolveInitialTopMostIndex({
        virtualized: useVirtualized,
        initialScroll,
        focusIndex,
        rowCount: rowCountRef.current,
      }),
    [cacheKey, focusIndex, initialScroll, useVirtualized],
  );

  const context = useMemo<ListContext>(
    () => ({
      listTestId,
      listClassName,
      layoutVersion,
      onListElement: handleListElement,
      onListLayout: handleListLayout,
      onScrollerLayout: handleScrollerLayout,
    }),
    [
      listTestId,
      listClassName,
      layoutVersion,
      handleListElement,
      handleListLayout,
      handleScrollerLayout,
    ],
  );

  const increaseViewportBy = useMemo(
    () => ({
      top: Math.min(overscan * 40, 240),
      bottom: 360,
    }),
    [overscan],
  );

  const computeItemKey = useCallback(
    (virtualIndex: number) => {
      const localIndex = virtualIndex - firstItemIndex;
      return keys[localIndex] ?? virtualIndex;
    },
    [firstItemIndex, keys],
  );

  const itemContent = useCallback(
    (virtualIndex: number) => {
      const localIndex = virtualIndex - firstItemIndex;
      if (localIndex < 0 || localIndex >= keys.length) return null;
      return renderRow(localIndex);
    },
    [firstItemIndex, keys.length, renderRow],
  );

  const handleStartReached = useCallback(() => {
    if (!settledRef.current) return;
    if (
      scrollParent !== null &&
      pinBottomRef.current &&
      scrollParent.scrollHeight > scrollParent.clientHeight
    ) {
      return;
    }
    maybeLoadEarlier(false);
  }, [scrollParent, maybeLoadEarlier]);

  const handleTotalListHeightChanged = useCallback(() => {
    if (pinBottomRef.current) {
      if (settledRef.current) {
        if (scrollParent !== null) {
          recordObservedScrollHeight(scrollParent.scrollHeight);
          if (listElementRef.current !== null) {
            syncScrollerMinHeight(
              listElementRef.current,
              scrollParent.clientHeight,
              allowScrollerShrinkRef.current,
            );
          }
        }
        snapToBottom();
      }
    } else {
      clearScrollerHeightClamp(listElementRef.current);
      if (suppressTailAnchorRef.current) onAnchoredLayoutChangeRef.current?.();
      else alignAnchor();
    }
  }, [scrollParent, snapToBottom, alignAnchor, recordObservedScrollHeight]);

  if (scrollParent === null || !hasRows) return null;

  if (!useVirtualized) {
    return (
      <div
        ref={handleListElement}
        data-testid={listTestId}
        className={cn('w-full min-w-0', listClassName)}
        style={{ overflowAnchor: 'none', visibility: 'visible', transform: 'translateZ(0)' }}
      >
        {keys.map((key, index) => (
          <Fragment key={key}>{renderRow(index)}</Fragment>
        ))}
      </div>
    );
  }

  return (
    <Virtuoso
      key={cacheKey}
      ref={virtuosoRef}
      customScrollParent={scrollParent}
      totalCount={keys.length}
      firstItemIndex={firstItemIndex}
      initialTopMostItemIndex={initialJumpDone ? undefined : initialTopMostItemIndex}
      defaultItemHeight={defaultItemHeight}
      increaseViewportBy={increaseViewportBy}
      computeItemKey={computeItemKey}
      itemContent={itemContent}
      startReached={handleStartReached}
      followOutput={false}
      totalListHeightChanged={handleTotalListHeightChanged}
      components={virtuosoComponents}
      context={context}
    />
  );
}
