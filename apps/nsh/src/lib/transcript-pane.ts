import { type ScrollEvent, type ScrollRef, signal, untracked, type ViewRef, type WheelEvent } from "nsh";
import { t } from "../i18n";
import { screensFromEnd } from "./conversation-find";
import { computeReplyTopScrollTarget, type TranscriptScrollController } from "./transcript-follow";
import { selectionQuote } from "../store/app-store";
import { TOP_BAR_HEIGHT } from "../ui/scroll-edge";

export function usePaneArea(initialWidth = 336) {
  const paneArea = signal({ left: 0, width: initialWidth });
  let ref: ViewRef | undefined;
  const sync = async (fallbackWidth?: number) => {
    const measured = await ref?.measure();
    if (measured) {
      paneArea.set({ left: measured.pagePosition.x, width: measured.bounds.size.width });
    } else if (fallbackWidth !== undefined) {
      paneArea.set({ left: untracked(paneArea).left, width: fallbackWidth });
    }
  };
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

export function createSelectionHandlers(
  source: () => string,
  onQuote: (text: string) => void,
  onBeforeSelect?: () => void,
) {
  return {
    onSelectionChange: (e: {
      dragging?: boolean;
      text: string;
      pageBounds?: { origin: { x: number; y: number }; size: { width: number; height: number } };
    }) => {
      if (e.dragging) return;
      const text = e.text.trim();
      const key = source();
      if (text.length > 0) {
        onBeforeSelect?.();
        selectionQuote.set({ source: key, text, pageBounds: e.pageBounds });
      } else if (selectionQuote()?.source === key) {
        selectionQuote.set(null);
      }
    },
    selectionMenu: [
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
    ],
  };
}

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

export function createSubTranscriptScroller(opts: {
  ctrl: TranscriptScrollController;
  farFromLatest: { set: (v: boolean) => void };
  getScrollRef: () => ScrollRef | undefined;
  getReplyView: (key: string) => ViewRef | undefined;
  scrollMeta: () => {
    hasEarlier: boolean;
    earlierLoading: boolean;
    earlierError: boolean;
    running: boolean;
  };
  onAutoLoad?: () => void;
  onCancelFollow?: () => void;
}) {
  const userScrollHandlers = createTranscriptUserScrollHandlers({
    ctrl: opts.ctrl,
    onCancelFollow: opts.onCancelFollow,
  });
  const anchorReplyTop = async (replyKey: string) => {
    const snap = opts.ctrl.snapshot();
    const contentHeight = Math.max(snap.lastContentHeight, snap.measuredContentHeight);
    const reachedTop = await scrollReplyTopIntoView({
      replyView: opts.getReplyView(replyKey),
      scrollRef: opts.getScrollRef(),
      lastOffsetY: snap.lastOffsetY,
      lastContentHeight: contentHeight,
      viewportHeight: snap.viewportHeight,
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
  const onScroll = (e: ScrollEvent) => {
    const far = screensFromEnd({ offset: e.offset.y, viewport: e.size.height, content: e.contentSize.height }) > 1;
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
    if (res.cancelEndFollow) opts.onCancelFollow?.();
    if (res.grewWhilePinnedBottom) {
      opts.ctrl.noteProgrammaticScrollToEnd();
      opts.getScrollRef()?.scrollToEnd({ animated: false });
    }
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
      opts.ctrl.noteProgrammaticScrollToEnd();
      opts.getScrollRef()?.scrollToEnd({ animated: false });
    }
  };
  const jumpToLatest = () => {
    opts.ctrl.onJumpToLatest();
    opts.farFromLatest.set(false);
    opts.ctrl.noteProgrammaticScrollToEnd();
    opts.getScrollRef()?.scrollToEnd({ animated: true });
  };
  return { anchorReplyTop, onScroll, onSpacerLayout, jumpToLatest, ...userScrollHandlers };
}
