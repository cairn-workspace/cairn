import { effect, type ScrollEvent, type ScrollRef, signal, untracked, type ViewRef, type WheelEvent } from "nsh";
import type { MenuItem } from "nsh/desktop";
import { t } from "../i18n";
import { panelResizing } from "./panel-resize";
import { computeReplyTopScrollTarget, type TranscriptScrollController } from "./transcript-follow";
import { selectionQuote } from "../store/app-store";
import { TOP_BAR_HEIGHT } from "../ui/scroll-edge";

export function usePaneArea(initialWidth = 336) {
  const paneArea = signal({ left: 0, width: Math.round(initialWidth) });
  let ref: ViewRef | undefined;
  const sync = async (fallbackWidth?: number) => {
    if (untracked(panelResizing)) {
      if (fallbackWidth !== undefined) {
        const rounded = Math.round(fallbackWidth);
        const cur = untracked(paneArea);
        if (rounded > 0 && cur.width !== rounded) {
          paneArea.set({ left: cur.left, width: rounded });
        }
      }
      return;
    }
    const measured = await ref?.measure();
    if (untracked(panelResizing)) return;
    if (measured) {
      const nextLeft = Math.round(measured.pagePosition.x);
      const nextWidth = Math.round(measured.bounds.size.width);
      const cur = untracked(paneArea);
      if (cur.left !== nextLeft || cur.width !== nextWidth) {
        paneArea.set({ left: nextLeft, width: nextWidth });
      }
    } else if (fallbackWidth !== undefined) {
      const rounded = Math.round(fallbackWidth);
      const cur = untracked(paneArea);
      if (rounded > 0 && cur.width !== rounded) {
        paneArea.set({ left: cur.left, width: rounded });
      }
    }
  };
  let wasResizing = false;
  effect(() => {
    const active = panelResizing();
    if (wasResizing && !active) void sync();
    wasResizing = active;
  });
  return {
    area: paneArea,
    refresh: () => sync(),
    setRef: (next: ViewRef | undefined) => {
      ref = next;
    },
    onLayout: (width: number) => {
      void sync(width);
    },
  };
}

type SelectionChangeEvent = {
  dragging?: boolean;
  text: string;
  pageBounds?: { origin: { x: number; y: number }; size: { width: number; height: number } };
};

export function createSelectionHandlers(
  source: () => string,
  onQuote: (text: string) => void,
  onBeforeSelect?: () => void,
) {
  const handleSelection = (e: SelectionChangeEvent, msgKey?: string) => {
    if (e.dragging) return;
    const text = e.text.trim();
    const key = source();
    if (text.length > 0) {
      onBeforeSelect?.();
      selectionQuote.set({ source: key, ...(msgKey ? { msgKey } : {}), text, pageBounds: e.pageBounds });
    } else if (selectionQuote()?.source === key) {
      selectionQuote.set(null);
    }
  };
  return {
    onSelectionChange: (e: SelectionChangeEvent) => handleSelection(e),
    forMessage: (msgKey?: string) => (e: SelectionChangeEvent) => handleSelection(e, msgKey),
    contextMenu: [
      { role: "copy" },
      { role: "selectAll" },
      { type: "separator" },
      {
        label: t("convPane.quoteFollowup"),
        symbol: "quote.bubble",
        onSelect: () => {
          const s = selectionQuote();
          const key = source();
          if (s && s.source === key) {
            selectionQuote.set(null);
            onQuote(s.text);
          }
        },
      },
    ] satisfies MenuItem[],
  };
}

export type SelectionHandlers = ReturnType<typeof createSelectionHandlers>;

export async function scrollReplyTopIntoView(opts: {
  replyView: ViewRef | undefined;
  scrollRef: ScrollRef | undefined;
  lastOffsetY: number;
  lastContentHeight: number;
  viewportHeight: number;
  stillActive: () => boolean;
  onBeforeScroll?: (targetY: number) => void;
  topInset?: number;
}): Promise<boolean> {
  if (opts.lastContentHeight <= 0) return false;
  const [box, page] = await Promise.all([opts.replyView?.measure(), opts.scrollRef?.measure()]);
  if (!box || !page || !opts.scrollRef || !opts.stillActive()) return false;
  const replyContentY = opts.lastOffsetY + (box.pagePosition.y - page.pagePosition.y);
  const topInset = opts.topInset ?? TOP_BAR_HEIGHT + 12;
  const viewport = page.bounds.size.height || opts.viewportHeight;
  const maxScrollY = Math.max(0, opts.lastContentHeight - viewport);
  const replyTopY = Math.max(0, replyContentY - topInset);
  const targetY = computeReplyTopScrollTarget({
    replyContentY,
    topInset,
    contentHeight: opts.lastContentHeight,
    viewportHeight: viewport,
  });
  opts.onBeforeScroll?.(targetY);
  opts.scrollRef.scrollTo({ y: targetY, animated: false });
  return maxScrollY >= replyTopY - 1;
}

export function createTranscriptUserScrollHandlers(opts: {
  ctrl: TranscriptScrollController;
  onCancelFollow?: () => void;
}) {
  return {
    onWheel: (e: WheelEvent) => {
      if (e.delta.y < -0.5) {
        if (opts.ctrl.onUserScrollUp()) opts.onCancelFollow?.();
      } else if (e.delta.y > 0.5) {
        opts.ctrl.onUserScrollDown();
      }
    },
    onScrollBarDrag: (e: { offset: number; prevOffset: number }) => {
      if (e.offset < e.prevOffset - 1) {
        if (opts.ctrl.onUserScrollUp()) opts.onCancelFollow?.();
      } else if (e.offset > e.prevOffset + 1) {
        opts.ctrl.onUserScrollDown();
      }
    },
    onScrollDragStart: () => {
      opts.ctrl.onUserDragStart();
      opts.onCancelFollow?.();
    },
    onScrollDragEnd: () => {
      opts.ctrl.onUserDragEnd();
    },
  };
}

const FAR_FROM_LATEST_MIN_PX = 200;
const FAR_FROM_LATEST_SCREENS = 0.35;

export function isFarFromLatestScroll(scroll: {
  offset: number;
  viewport: number;
  content: number;
}): boolean {
  if (scroll.viewport <= 0 || scroll.content <= scroll.viewport) return false;
  const distanceFromEnd = Math.max(0, scroll.content - scroll.viewport - scroll.offset);
  const threshold = Math.min(FAR_FROM_LATEST_MIN_PX, scroll.viewport * FAR_FROM_LATEST_SCREENS);
  return distanceFromEnd > threshold;
}

export function createTranscriptScroller(opts: {
  ctrl: TranscriptScrollController;
  farFromLatest: { set: (v: boolean) => void };
  getScrollRef: () => ScrollRef | undefined;
  getReplyView: (key: string) => ViewRef | undefined;
  getViewportHeight?: () => number;
  scrollMeta: () => {
    hasEarlier: boolean;
    earlierLoading: boolean;
    earlierError: boolean;
    running: boolean;
  };
  onBeforeScrollEvent?: (e: ScrollEvent) => void;
  onAutoLoad?: () => void;
  onCancelFollow?: () => void;
}) {
  let replyAnchorTimer: ReturnType<typeof setTimeout> | undefined;
  let followTimer: ReturnType<typeof setTimeout> | undefined;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;

  const cancelFollow = () => {
    clearTimeout(replyAnchorTimer);
    clearTimeout(followTimer);
    clearTimeout(settleTimer);
    opts.onCancelFollow?.();
  };

  const followBottom = (animated = false) => {
    opts.ctrl.noteProgrammaticScrollToEnd();
    opts.getScrollRef()?.scrollToEnd({ animated });
  };

  const userScrollHandlers = createTranscriptUserScrollHandlers({
    ctrl: opts.ctrl,
    onCancelFollow: cancelFollow,
  });

  const anchorReplyTop = async (replyKey: string) => {
    const snap = opts.ctrl.snapshot();
    const contentHeight = Math.max(snap.lastContentHeight, snap.measuredContentHeight);
    const reachedTop = await scrollReplyTopIntoView({
      replyView: opts.getReplyView(replyKey),
      scrollRef: opts.getScrollRef(),
      lastOffsetY: snap.lastOffsetY,
      lastContentHeight: contentHeight,
      viewportHeight: snap.viewportHeight || opts.getViewportHeight?.() || 0,
      stillActive: () => {
        const cur = opts.ctrl.snapshot();
        return cur.pinned && !cur.held && cur.anchoredReplyKey === replyKey;
      },
      onBeforeScroll: (targetY) => opts.ctrl.noteProgrammaticScrollTo(targetY),
    });
    if (reachedTop && opts.ctrl.snapshot().anchoredReplyKey === replyKey) {
      opts.ctrl.markReplyAnchorSettled(true);
    }
  };

  const scheduleReplyAnchor = (replyKey: string, delayMs = 60) => {
    clearTimeout(replyAnchorTimer);
    replyAnchorTimer = setTimeout(() => void anchorReplyTop(replyKey), delayMs);
  };

  const scheduleBottomFollow = (followOpts?: {
    animated?: boolean;
    settleMs?: number;
    delayMs?: number;
    onlyMode?: "bottom" | "top-of-reply";
  }) => {
    const snap = opts.ctrl.snapshot();
    if (!snap.pinned || snap.held || snap.userDragging) return;
    if (followOpts?.settleMs && followOpts.settleMs > 0) {
      opts.ctrl.beginSettling();
      clearTimeout(settleTimer);
      settleTimer = setTimeout(() => opts.ctrl.clearSettling(), followOpts.settleMs);
    }
    clearTimeout(followTimer);
    followTimer = setTimeout(() => {
      const cur = opts.ctrl.snapshot();
      if (!cur.pinned || cur.held || cur.userDragging) return;
      if (followOpts?.onlyMode && cur.mode !== followOpts.onlyMode) return;
      followBottom(followOpts?.animated ?? false);
    }, followOpts?.delayMs ?? 60);
  };

  const syncReplyFollow = (syncOpts: {
    latestReplyKey: string | null;
    hasItems: boolean;
    animated?: boolean;
    settleMs?: number;
    delayMs?: number;
    onlyMode?: "bottom" | "top-of-reply";
  }) => {
    const { shouldAnchorReplyTop } = opts.ctrl.onReplyKey(syncOpts.latestReplyKey);
    if (shouldAnchorReplyTop && syncOpts.latestReplyKey) {
      scheduleReplyAnchor(syncOpts.latestReplyKey, syncOpts.delayMs ?? 60);
      return;
    }
    if ((opts.ctrl.mode() === "bottom" || !syncOpts.latestReplyKey) && syncOpts.hasItems) {
      scheduleBottomFollow({
        animated: syncOpts.animated,
        settleMs: syncOpts.settleMs,
        delayMs: syncOpts.delayMs,
        onlyMode: syncOpts.onlyMode,
      });
    }
  };

  const onScroll = (e: ScrollEvent) => {
    opts.onBeforeScrollEvent?.(e);
    const far = isFarFromLatestScroll({
      offset: e.offset.y,
      viewport: e.size.height,
      content: e.contentSize.height,
    });
    opts.farFromLatest.set(far);
    const meta = opts.scrollMeta();
    const res = opts.ctrl.onScroll({
      offsetY: e.offset.y,
      viewportHeight: e.size.height,
      contentHeight: e.contentSize.height,
      farFromLatest: far,
      hasEarlier: meta.hasEarlier,
      earlierLoading: meta.earlierLoading,
      earlierError: meta.earlierError,
      running: meta.running,
    });
    if (res.cancelEndFollow) cancelFollow();
    if (res.grewWhilePinnedBottom) followBottom(false);
    if (res.triggerAutoLoad) opts.onAutoLoad?.();
  };

  const onSpacerLayout = (approxContentHeight: number) => {
    const compensated = opts.ctrl.consumeEarlierPrepend(approxContentHeight);
    if (compensated !== null) {
      opts.getScrollRef()?.scrollTo({ y: compensated, animated: false });
      return;
    }
    const prevMeasured = opts.ctrl.snapshot().measuredContentHeight;
    const { pendingReplyKey } = opts.ctrl.noteContentHeight(approxContentHeight);
    if (pendingReplyKey) {
      void anchorReplyTop(pendingReplyKey);
      return;
    }
    const snap = opts.ctrl.snapshot();
    if (
      snap.mode === "bottom" &&
      snap.pinned &&
      !snap.held &&
      !snap.userDragging &&
      approxContentHeight > prevMeasured
    ) {
      followBottom(false);
      return;
    }
    if (!snap.pinned || snap.held || snap.userDragging) {
      const viewport = snap.viewportHeight || opts.getViewportHeight?.() || 0;
      const far = isFarFromLatestScroll({
        offset: snap.lastOffsetY,
        viewport,
        content: approxContentHeight,
      });
      opts.farFromLatest.set(far);
    }
  };

  const jumpToLatest = () => {
    opts.ctrl.onJumpToLatest();
    opts.farFromLatest.set(false);
    followBottom(true);
  };

  return {
    anchorReplyTop,
    followBottom,
    scheduleReplyAnchor,
    scheduleBottomFollow,
    syncReplyFollow,
    cancelFollow,
    dispose: cancelFollow,
    onScroll,
    onSpacerLayout,
    jumpToLatest,
    ...userScrollHandlers,
  };
}

export type TranscriptScroller = ReturnType<typeof createTranscriptScroller>;
