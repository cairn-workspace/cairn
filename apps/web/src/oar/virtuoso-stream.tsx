import { cn } from 'cn';
import {
  Fragment,
  forwardRef,
  type HTMLAttributes,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { type Components, Virtuoso, type VirtuosoHandle } from 'react-virtuoso';

export const SNAP_BOTTOM_DEADBAND_PX = 2;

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

interface ListContext {
  listTestId?: string | undefined;
  listClassName?: string | undefined;
  onListElement?: (el: HTMLDivElement | null) => void;
}

const VirtuosoList = forwardRef<
  HTMLDivElement,
  HTMLAttributes<HTMLDivElement> & { context?: ListContext }
>(function VirtuosoList({ context, className, style, ...props }, ref) {
  const setRef = useCallback(
    (node: HTMLDivElement | null) => {
      if (typeof ref === 'function') {
        ref(node);
      } else if (ref != null) {
        ref.current = node;
      }
      context?.onListElement?.(node);
    },
    [ref, context],
  );
  return (
    <div
      ref={setRef}
      data-testid={context?.listTestId}
      className={cn(
        'w-full min-w-0 [&>[data-item-index]]:flow-root',
        context?.listClassName,
        className,
      )}
      style={{ ...style, overflowAnchor: 'none', visibility: 'visible' }}
      {...props}
    />
  );
});

const virtuosoComponents: Components<unknown, ListContext> = {
  List: VirtuosoList,
};

export function computePrependedCount(
  prevKeys: readonly (string | number)[],
  nextKeys: readonly (string | number)[],
): number {
  if (prevKeys.length === 0 || nextKeys.length <= prevKeys.length) return 0;
  const firstPrev = prevKeys[0];
  if (firstPrev === undefined) return 0;
  const shiftedIndex = nextKeys.indexOf(firstPrev);
  if (shiftedIndex <= 0) return 0;
  if (prevKeys.length > 1 && nextKeys[shiftedIndex + 1] !== prevKeys[1]) return 0;
  return shiftedIndex;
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
  overscan = 4,
  defaultItemHeight = DEFAULT_ITEM_HEIGHT,
  listTestId,
  listClassName,
  handleRef,
  renderRow,
}: VirtuosoStreamProps) {
  const virtuosoRef = useRef<VirtuosoHandle | null>(null);
  const firstItemIndexRef = useRef(BASE_FIRST_ITEM_INDEX);
  const prevCacheKeyRef = useRef(cacheKey);
  const prevKeysRef = useRef<readonly (string | number)[]>(keys);
  const pinBottomRef = useRef(initialScroll === 'bottom' && focusIndex === null);
  const settledRef = useRef(false);
  const prevFollowOutputRef = useRef(followOutput);
  const justPinnedRef = useRef(false);
  const lastScrollTopRef = useRef<number | null>(null);
  const snapFrameRef = useRef(0);
  const wheelUpGuardRef = useRef(createWheelUpYankGuard());
  const virtualized = keys.length >= VIRTUALIZE_MIN_ROWS;
  const virtualizedRef = useRef(virtualized);
  virtualizedRef.current = virtualized;
  const [initialJumpDone, setInitialJumpDone] = useState(false);
  const [listElement, setListElement] = useState<HTMLDivElement | null>(null);
  const listElementRef = useRef<HTMLDivElement | null>(null);
  const pendingAnchorRef = useRef<{
    index: string;
    beforeTop: number;
    until: number;
    shifted: boolean;
    appendOnly: boolean;
  } | null>(null);

  const captureVisibleAnchor = (untilMs: number, appendOnly: boolean) => {
    if (pendingAnchorRef.current !== null && Date.now() <= pendingAnchorRef.current.until) {
      pendingAnchorRef.current.until = Date.now() + untilMs;
      if (!appendOnly) pendingAnchorRef.current.appendOnly = false;
      return;
    }
    if (scrollParent === null || listElementRef.current === null) return;
    const vpRect = scrollParent.getBoundingClientRect();
    const vpTop = vpRect.top;
    const vpBottom = vpRect.bottom;
    const rows = listElementRef.current.querySelectorAll<HTMLElement>('[data-item-index]');
    for (const row of rows) {
      const rect = row.getBoundingClientRect();
      if (rect.bottom > vpTop + 4 && rect.top <= vpBottom) {
        const idx = row.getAttribute('data-item-index');
        if (idx !== null) {
          pendingAnchorRef.current = {
            index: idx,
            beforeTop: rect.top - vpTop,
            until: Date.now() + untilMs,
            shifted: false,
            appendOnly,
          };
        }
        break;
      }
    }
  };

  if (prevCacheKeyRef.current !== cacheKey) {
    prevCacheKeyRef.current = cacheKey;
    firstItemIndexRef.current = BASE_FIRST_ITEM_INDEX;
    pinBottomRef.current = initialScroll === 'bottom' && focusIndex === null;
    settledRef.current = false;
    pendingAnchorRef.current = null;
    justPinnedRef.current = false;
    lastScrollTopRef.current = null;
  } else if (prevKeysRef.current !== keys) {
    const prepended = computePrependedCount(prevKeysRef.current, keys);
    if (prepended > 0) {
      if (!pinBottomRef.current) {
        captureVisibleAnchor(1500, false);
      }
      firstItemIndexRef.current = Math.max(0, firstItemIndexRef.current - prepended);
    } else if (keys.length === 0) {
      firstItemIndexRef.current = BASE_FIRST_ITEM_INDEX;
    } else if (!pinBottomRef.current && settledRef.current) {
      captureVisibleAnchor(600, true);
    }
  }
  prevKeysRef.current = keys;

  if (focusIndex !== null) {
    pinBottomRef.current = false;
    justPinnedRef.current = false;
  } else if (
    prevFollowOutputRef.current &&
    !followOutput &&
    settledRef.current &&
    snapFrameRef.current === 0
  ) {
    pinBottomRef.current = false;
    justPinnedRef.current = false;
  } else if (!prevFollowOutputRef.current && followOutput && initialScroll === 'bottom') {
    pinBottomRef.current = true;
    justPinnedRef.current = true;
    wheelUpGuardRef.current.clear();
  }
  prevFollowOutputRef.current = followOutput;

  const firstItemIndex = firstItemIndexRef.current;

  const snapControllerRef = useRef(createBottomSnapController());
  const lastScrollHeightRef = useRef(0);
  const programmaticScrollRef = useRef(false);
  const programmaticFrameRef = useRef(0);

  const snapToBottom = useCallback((): boolean => {
    if (scrollParent === null) return false;
    programmaticScrollRef.current = true;
    const moved = snapControllerRef.current.snap(scrollParent);
    lastScrollHeightRef.current = scrollParent.scrollHeight;
    lastScrollTopRef.current = scrollParent.scrollTop;
    if (programmaticFrameRef.current === 0) {
      programmaticFrameRef.current = requestAnimationFrame(() => {
        programmaticFrameRef.current = 0;
        programmaticScrollRef.current = false;
      });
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
    if (pendingAnchorRef.current === null) return;
    alignAnchor();
    const frame = requestAnimationFrame(alignAnchor);
    return () => cancelAnimationFrame(frame);
  }, [scrollParent, keys.length, followOutput, cacheKey, snapToBottom, alignAnchor]);

  useEffect(() => {
    settledRef.current = false;
    snapControllerRef.current.reset();
    wheelUpGuardRef.current.clear();
    setInitialJumpDone(false);
  }, [cacheKey]);

  useEffect(() => {
    if (!virtualized) {
      setInitialJumpDone(false);
    }
  }, [virtualized]);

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

  useEffect(() => {
    if (scrollParent === null || keys.length === 0) return;
    let frame2 = 0;
    const frame1 = requestAnimationFrame(() => {
      if (pinBottomRef.current) snapToBottom();
      frame2 = requestAnimationFrame(() => {
        if (pinBottomRef.current) snapToBottom();
        settledRef.current = true;
        if (virtualizedRef.current) setInitialJumpDone(true);
        const curEarlier = earlierRef.current;
        if (
          hasEarlierRef.current &&
          curEarlier != null &&
          !curEarlier.loading &&
          !curEarlier.failed
        ) {
          if (
            (listElementRef.current?.childElementCount ?? 0) > 0 &&
            scrollParent.scrollHeight <= scrollParent.clientHeight
          ) {
            maybeLoadEarlier(false);
          }
        }
      });
    });
    return () => {
      cancelAnimationFrame(frame1);
      if (frame2 !== 0) cancelAnimationFrame(frame2);
    };
  }, [scrollParent, keys.length, followOutput, cacheKey, snapToBottom, maybeLoadEarlier]);

  const handleListElement = useCallback(
    (el: HTMLDivElement | null) => {
      listElementRef.current = el;
      setListElement((prev) => (prev === el ? prev : el));
      if (el !== null && pinBottomRef.current && settledRef.current) {
        scheduleSnapOrAlign();
      }
    },
    [scheduleSnapOrAlign],
  );

  useEffect(() => {
    if (listElement === null || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      scheduleSnapOrAlign();
    });
    observer.observe(listElement);
    if (scrollParent !== null) observer.observe(scrollParent);
    return () => observer.disconnect();
  }, [listElement, scrollParent, scheduleSnapOrAlign]);

  useEffect(() => {
    if (scrollParent === null || initialScroll !== 'bottom') return;
    const onWheel = (event: WheelEvent) => {
      pendingAnchorRef.current = null;
      lastScrollTopRef.current = scrollParent.scrollTop;
      if (event.deltaY < 0) {
        pinBottomRef.current = false;
        settledRef.current = true;
        wheelUpGuardRef.current.arm(scrollParent.scrollTop);
        if (virtualizedRef.current) setInitialJumpDone(true);
      } else if (event.deltaY > 0) {
        wheelUpGuardRef.current.clear();
      }
    };
    const onTouchMove = () => {
      pendingAnchorRef.current = null;
      pinBottomRef.current = false;
      settledRef.current = true;
      if (virtualizedRef.current) setInitialJumpDone(true);
    };
    const onScroll = () => {
      if (programmaticScrollRef.current && pinBottomRef.current) {
        return;
      }
      if (!settledRef.current && pinBottomRef.current) {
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
      if (!pinBottomRef.current && pendingAnchorRef.current !== null) {
        alignAnchor();
      }
      const needsScrollUpCheck =
        settledRef.current &&
        pinBottomRef.current &&
        snapFrameRef.current === 0 &&
        (prevTop === null || currentTop < prevTop - 4);
      const needsTopLoadCheck = settledRef.current && currentTop <= TOP_LOAD_EDGE;
      if (!needsScrollUpCheck && !needsTopLoadCheck) return;
      const currentHeight = scrollParent.scrollHeight;
      lastScrollHeightRef.current = currentHeight;
      if (needsScrollUpCheck) {
        const gap = currentHeight - currentTop - scrollParent.clientHeight;
        if (gap > 48) {
          pinBottomRef.current = false;
        }
      }
      if (
        needsTopLoadCheck &&
        (!pinBottomRef.current || currentHeight <= scrollParent.clientHeight)
      ) {
        maybeLoadEarlier(false);
      }
    };
    scrollParent.addEventListener('wheel', onWheel, { passive: true });
    scrollParent.addEventListener('touchmove', onTouchMove, { passive: true });
    scrollParent.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      scrollParent.removeEventListener('wheel', onWheel);
      scrollParent.removeEventListener('touchmove', onTouchMove);
      scrollParent.removeEventListener('scroll', onScroll);
    };
  }, [scrollParent, initialScroll, maybeLoadEarlier, alignAnchor, scheduleSnapOrAlign]);

  useImperativeHandle(
    handleRef,
    () => ({
      scrollToIndex: (index, options) => {
        if (index < 0 || index >= keys.length) return;
        pendingAnchorRef.current = null;
        wheelUpGuardRef.current.clear();
        virtuosoRef.current?.scrollToIndex({
          index,
          align: options?.align ?? 'center',
          behavior: options?.behavior ?? 'auto',
        });
      },
    }),
    [keys.length],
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
        virtualized,
        initialScroll,
        focusIndex,
        rowCount: prevKeysRef.current.length,
      }),
    [cacheKey, focusIndex, initialScroll, virtualized],
  );

  const context = useMemo<ListContext>(
    () => ({ listTestId, listClassName, onListElement: handleListElement }),
    [listTestId, listClassName, handleListElement],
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
      scheduleSnapOrAlign();
    } else {
      alignAnchor();
    }
  }, [scheduleSnapOrAlign, alignAnchor]);

  if (scrollParent === null || keys.length === 0) return null;

  if (keys.length < VIRTUALIZE_MIN_ROWS) {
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
      increaseViewportBy={{
        top: Math.min(overscan * 40, 240),
        bottom: 900,
      }}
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
