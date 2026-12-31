const NEAR_END_PX = 48;
export const AUTO_LOAD_TOP_PX = 120;

export type TranscriptScrollMode = "bottom" | "top-of-reply";

export function endInView(scroll: { offset: number; viewport: number; content: number }): boolean | null {
  if (scroll.viewport === 0) return null;
  return scroll.offset + scroll.viewport >= scroll.content - NEAR_END_PX;
}

export const keepsHold = (held: boolean, scroll: { atEnd: boolean; moved: number }): boolean => held && !(scroll.atEnd && scroll.moved > 1);

export interface ScrollPlace {
  y: number;
  height: number;
  viewport?: number;
}

function maxScrollOf(place: ScrollPlace): number {
  if (place.viewport === undefined || place.viewport <= 0) return Number.POSITIVE_INFINITY;
  return Math.max(0, place.height - place.viewport);
}

function clampScrollY(place: ScrollPlace): number {
  return Math.max(0, Math.min(place.y, maxScrollOf(place)));
}

export function readerScrolledUp(before: ScrollPlace, now: ScrollPlace): boolean {
  const beforeMax = maxScrollOf(before);
  const nowMax = maxScrollOf(now);
  const maxScrollShrink =
    Number.isFinite(beforeMax) && Number.isFinite(nowMax)
      ? Math.max(0, beforeMax - nowMax)
      : Math.max(0, before.height - now.height);
  const upwardDelta = clampScrollY(before) - clampScrollY(now);
  return upwardDelta > maxScrollShrink + 1;
}

export function staysPinned(pinned: boolean, atEnd: boolean, before: ScrollPlace, now: ScrollPlace): boolean {
  if (readerScrolledUp(before, now)) return false;
  const clampedMoved = clampScrollY(now) - clampScrollY(before);
  if (atEnd && clampedMoved > 1) return true;
  return pinned;
}

const PAGE_FOOT = 20;
export const footUnderDock = (dock: number): number => Math.max(0, dock - 12);
export const endOffset = (page: { top: number; dock: number; viewport: number }): number =>
  Math.max(0, page.top + footUnderDock(page.dock) + PAGE_FOOT - page.viewport);

export function shouldFollowLayout(state: {
  pinned: boolean;
  held: boolean;
  userDragging?: boolean;
  settling: boolean;
  running: boolean;
  composerResized: boolean;
  widthResized: boolean;
  mediaResized?: boolean;
  moved: number;
}): boolean {
  if (!state.pinned || state.held || state.userDragging) return false;
  return state.settling || state.running || state.composerResized || state.widthResized || Boolean(state.mediaResized);
}

export function shouldAutoLoadEarlier(state: {
  hasEarlier: boolean;
  loading: boolean;
  hasError: boolean;
  offsetY: number;
  moved: number;
  settling: boolean;
  contentHeight: number;
  viewportHeight: number;
  armed?: boolean;
  prependInFlight?: boolean;
}): boolean {
  if (!state.hasEarlier || state.loading || state.hasError || state.settling) return false;
  if (state.armed === false || state.prependInFlight) return false;
  if (state.viewportHeight <= 0 || state.contentHeight <= 0) return false;
  return state.offsetY <= AUTO_LOAD_TOP_PX && state.moved < -1;
}

export function computePrependScrollOffset(state: {
  prevOffsetY: number;
  prevContentHeight: number;
  nextContentHeight: number;
}): number {
  const delta = Math.max(0, state.nextContentHeight - state.prevContentHeight);
  return state.prevOffsetY + delta;
}

export function computeReplyTopScrollTarget(state: {
  replyContentY: number;
  topInset: number;
  contentHeight: number;
  viewportHeight: number;
}): number {
  const maxScrollY = Math.max(0, state.contentHeight - state.viewportHeight);
  const replyTopY = Math.max(0, state.replyContentY - state.topInset);
  return Math.min(replyTopY, maxScrollY);
}

export function latestTurnReplyKey(
  items: readonly { kind: string; key: string }[],
  hasPendingUserInput = false,
): string | null {
  if (hasPendingUserInput) return null;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    if (item.kind === "user") return null;
    if (item.kind === "assistant") return item.key;
  }
  return null;
}

export interface EarlierPrependAnchor {
  readonly prevOffsetY: number;
  readonly prevContentHeight: number;
  readonly ready: boolean;
}

export interface TranscriptScrollSnapshot {
  readonly mode: TranscriptScrollMode;
  readonly pinned: boolean;
  readonly held: boolean;
  readonly userDragging: boolean;
  readonly settling: boolean;
  readonly anchoredReplyKey: string | null;
  readonly farFromLatest: boolean;
  readonly lastOffsetY: number;
  readonly lastContentHeight: number;
  readonly measuredContentHeight: number;
  readonly viewportHeight: number;
  readonly prependAnchor: EarlierPrependAnchor | null;
}

export interface TranscriptScrollController {
  mode(): TranscriptScrollMode;
  setMode(mode: TranscriptScrollMode): void;
  snapshot(): TranscriptScrollSnapshot;
  reset(opts?: { pinned?: boolean; held?: boolean }): void;
  onTraceHold(): void;
  onSend(): void;
  onJumpToLatest(): void;
  noteViewportHeight(height: number): void;
  noteContentHeight(height: number): { pendingReplyKey: string | null };
  noteProgrammaticScrollToEnd(): void;
  noteProgrammaticScrollTo(targetY: number): void;
  onUserScrollUp(): boolean;
  onUserScrollDown(): void;
  onUserDragStart(): void;
  onUserDragEnd(): void;
  onScroll(event: {
    offsetY: number;
    viewportHeight: number;
    contentHeight: number;
    farFromLatest: boolean;
    hasEarlier: boolean;
    earlierLoading: boolean;
    earlierError: boolean;
    running: boolean;
  }): {
    grewWhilePinnedBottom: boolean;
    triggerAutoLoad: boolean;
    clearSettling: boolean;
    cancelEndFollow: boolean;
  };
  onReplyKey(replyKey: string | null): { shouldAnchorReplyTop: boolean };
  markReplyAnchorSettled(settled: boolean): void;
  beginSettling(): void;
  clearSettling(): void;
  beginEarlierPrepend(): EarlierPrependAnchor;
  notifyEarlierPrepended(addedCount: number): void;
  consumeEarlierPrepend(nextContentHeight: number): number | null;
  cancelEarlierPrepend(): void;
  shouldFollowBottomLayout(opts: {
    running: boolean;
    composerResized: boolean;
    widthResized: boolean;
    mediaResized?: boolean;
    moved: number;
  }): boolean;
}

export function createTranscriptScrollState(initialMode: TranscriptScrollMode = "bottom"): TranscriptScrollController {
  let mode: TranscriptScrollMode = initialMode;
  let pinned = true;
  let held = false;
  let userDragging = false;
  let settling = false;
  let anchoredReplyKey: string | null = null;
  let farFromLatest = false;
  let lastOffsetY = 0;
  let lastContentHeight = 0;
  let measuredContentHeight = 0;
  let viewportHeight = 0;
  let pendingReplyAnchor = false;
  let replyAnchorSettled = false;
  let prependAnchor: EarlierPrependAnchor | null = null;
  let prependInFlight = false;
  let autoLoadArmed = true;
  let programmaticFollowPending = false;
  let suppressRePinEcho = false;
  let pendingProgrammaticTargetY: number | null = null;

  return {
    mode: () => mode,
    setMode(next) {
      if (mode === next) return;
      mode = next;
      anchoredReplyKey = null;
      replyAnchorSettled = false;
      pendingProgrammaticTargetY = null;
    },
    snapshot: () => ({
      mode,
      pinned,
      held,
      userDragging,
      settling,
      anchoredReplyKey,
      farFromLatest,
      lastOffsetY,
      lastContentHeight,
      measuredContentHeight,
      viewportHeight,
      prependAnchor,
    }),
    reset(opts) {
      pinned = opts?.pinned ?? true;
      held = opts?.held ?? false;
      userDragging = false;
      settling = false;
      anchoredReplyKey = null;
      pendingReplyAnchor = false;
      replyAnchorSettled = false;
      farFromLatest = false;
      lastOffsetY = 0;
      lastContentHeight = 0;
      measuredContentHeight = 0;
      prependAnchor = null;
      prependInFlight = false;
      autoLoadArmed = true;
      programmaticFollowPending = false;
      suppressRePinEcho = false;
      pendingProgrammaticTargetY = null;
    },
    onTraceHold() {
      held = true;
      pinned = false;
      settling = false;
      anchoredReplyKey = null;
      pendingReplyAnchor = false;
      replyAnchorSettled = false;
      if (programmaticFollowPending) suppressRePinEcho = true;
      programmaticFollowPending = false;
      pendingProgrammaticTargetY = null;
    },
    onSend() {
      pinned = true;
      held = false;
      anchoredReplyKey = null;
      pendingReplyAnchor = false;
      replyAnchorSettled = false;
      programmaticFollowPending = false;
      suppressRePinEcho = false;
      pendingProgrammaticTargetY = null;
    },
    onJumpToLatest() {
      pinned = true;
      held = false;
      anchoredReplyKey = null;
      pendingReplyAnchor = false;
      replyAnchorSettled = false;
      farFromLatest = false;
      programmaticFollowPending = false;
      suppressRePinEcho = false;
      pendingProgrammaticTargetY = null;
    },
    noteViewportHeight(height) {
      if (height > 0) viewportHeight = height;
    },
    noteProgrammaticScrollToEnd() {
      const expectedMax = Math.max(0, Math.max(lastContentHeight, measuredContentHeight) - viewportHeight);
      if (expectedMax > lastOffsetY + 0.5 || lastContentHeight === 0) {
        programmaticFollowPending = true;
      }
    },
    noteProgrammaticScrollTo(targetY) {
      pendingProgrammaticTargetY = targetY;
    },
    onUserScrollUp() {
      const knownContent = Math.max(lastContentHeight, measuredContentHeight);
      if (viewportHeight > 0 && knownContent <= viewportHeight + 1) return false;
      pinned = false;
      held = true;
      settling = false;
      anchoredReplyKey = null;
      pendingReplyAnchor = false;
      replyAnchorSettled = false;
      if (!prependInFlight) autoLoadArmed = true;
      if (programmaticFollowPending) suppressRePinEcho = true;
      programmaticFollowPending = false;
      pendingProgrammaticTargetY = null;
      return true;
    },
    onUserScrollDown() {
      suppressRePinEcho = false;
    },
    onUserDragStart() {
      userDragging = true;
      settling = false;
      pendingProgrammaticTargetY = null;
    },
    onUserDragEnd() {
      userDragging = false;
    },
    noteContentHeight(height) {
      const prevMeasured = measuredContentHeight;
      if (height > 0) measuredContentHeight = height;
      if (
        mode === "top-of-reply" &&
        pinned &&
        !held &&
        anchoredReplyKey &&
        !replyAnchorSettled &&
        (pendingReplyAnchor || height > prevMeasured) &&
        Math.max(lastContentHeight, measuredContentHeight) > 0
      ) {
        pendingReplyAnchor = false;
        return { pendingReplyKey: anchoredReplyKey };
      }
      return { pendingReplyKey: null };
    },
    onScroll(event) {
      const moved = event.offsetY - lastOffsetY;
      const prevViewport = viewportHeight;
      farFromLatest = event.farFromLatest;
      viewportHeight = event.viewportHeight;
      const atEnd = endInView({
        offset: event.offsetY,
        viewport: event.viewportHeight,
        content: event.contentHeight,
      });
      const suppressBottomPinnedAutoLoad =
        mode === "bottom" &&
        pinned &&
        !held &&
        moved >= 0 &&
        event.contentHeight > event.viewportHeight;
      if (!prependInFlight && event.offsetY > AUTO_LOAD_TOP_PX) {
        autoLoadArmed = true;
      }
      const triggerAutoLoad = shouldAutoLoadEarlier({
        hasEarlier: event.hasEarlier,
        loading: event.earlierLoading,
        hasError: event.earlierError,
        offsetY: event.offsetY,
        moved,
        settling: settling || suppressBottomPinnedAutoLoad,
        contentHeight: event.contentHeight,
        viewportHeight: event.viewportHeight,
        armed: autoLoadArmed,
        prependInFlight,
      });
      if (atEnd === null) {
        lastOffsetY = event.offsetY;
        lastContentHeight = event.contentHeight;
        return {
          grewWhilePinnedBottom: false,
          triggerAutoLoad,
          clearSettling: false,
          cancelEndFollow: false,
        };
      }
      const matchedProgrammaticTarget =
        pendingProgrammaticTargetY !== null && Math.abs(event.offsetY - pendingProgrammaticTargetY) <= 2;
      if (pendingProgrammaticTargetY !== null) pendingProgrammaticTargetY = null;
      const wasProgrammaticEchoSuppressed = suppressRePinEcho;
      programmaticFollowPending = false;
      suppressRePinEcho = false;
      if (matchedProgrammaticTarget && pinned && !held) {
        lastOffsetY = event.offsetY;
        lastContentHeight = event.contentHeight;
        settling = false;
        return {
          grewWhilePinnedBottom: false,
          triggerAutoLoad,
          clearSettling: true,
          cancelEndFollow: false,
        };
      }
      const grew = event.contentHeight > lastContentHeight;
      const before: ScrollPlace = { y: lastOffsetY, height: lastContentHeight, viewport: prevViewport };
      const now: ScrollPlace = { y: event.offsetY, height: event.contentHeight, viewport: event.viewportHeight };
      const clampedMoved = clampScrollY(now) - clampScrollY(before);
      const scrolledUp = readerScrolledUp(before, now);
      if (scrolledUp) {
        held = true;
        pinned = false;
        if (mode === "top-of-reply") {
          anchoredReplyKey = null;
          pendingReplyAnchor = false;
          replyAnchorSettled = false;
        }
      } else if (!wasProgrammaticEchoSuppressed) {
        held = keepsHold(held, { atEnd, moved: clampedMoved });
        pinned = !held && staysPinned(pinned, atEnd, before, now);
      }
      lastOffsetY = event.offsetY;
      lastContentHeight = event.contentHeight;
      if (!pinned || atEnd) {
        settling = false;
        return {
          grewWhilePinnedBottom: false,
          triggerAutoLoad,
          clearSettling: true,
          cancelEndFollow: !pinned,
        };
      }
      const grewWhilePinnedBottom =
        mode === "bottom" && grew && !settling && event.running && !held && !userDragging;
      return {
        grewWhilePinnedBottom,
        triggerAutoLoad,
        clearSettling: false,
        cancelEndFollow: false,
      };
    },
    onReplyKey(replyKey) {
      if (mode !== "top-of-reply") return { shouldAnchorReplyTop: false };
      if (!replyKey) {
        anchoredReplyKey = null;
        replyAnchorSettled = false;
        return { shouldAnchorReplyTop: false };
      }
      if (!pinned || held || anchoredReplyKey === replyKey) {
        return { shouldAnchorReplyTop: false };
      }
      anchoredReplyKey = replyKey;
      replyAnchorSettled = false;
      pendingReplyAnchor = Math.max(lastContentHeight, measuredContentHeight) <= 0;
      return { shouldAnchorReplyTop: true };
    },
    markReplyAnchorSettled(settled) {
      replyAnchorSettled = settled;
    },
    beginSettling() {
      settling = true;
    },
    clearSettling() {
      settling = false;
    },
    beginEarlierPrepend() {
      held = true;
      pinned = false;
      settling = false;
      prependInFlight = true;
      autoLoadArmed = false;
      const baseContentHeight = measuredContentHeight > 0 ? measuredContentHeight : lastContentHeight;
      prependAnchor = {
        prevOffsetY: lastOffsetY,
        prevContentHeight: baseContentHeight,
        ready: false,
      };
      return prependAnchor;
    },
    notifyEarlierPrepended(addedCount) {
      if (!prependAnchor) {
        prependInFlight = false;
        return;
      }
      if (addedCount <= 0) {
        prependAnchor = null;
        prependInFlight = false;
        return;
      }
      prependAnchor = { ...prependAnchor, ready: true };
    },
    consumeEarlierPrepend(nextContentHeight) {
      if (!prependAnchor || !prependAnchor.ready) return null;
      const anchor = prependAnchor;
      prependAnchor = null;
      prependInFlight = false;
      if (nextContentHeight <= anchor.prevContentHeight) return null;
      const nextOffset = computePrependScrollOffset({
        prevOffsetY: anchor.prevOffsetY,
        prevContentHeight: anchor.prevContentHeight,
        nextContentHeight,
      });
      lastOffsetY = nextOffset;
      measuredContentHeight = nextContentHeight;
      lastContentHeight = Math.max(lastContentHeight, nextContentHeight);
      return nextOffset;
    },
    cancelEarlierPrepend() {
      prependAnchor = null;
      prependInFlight = false;
    },
    shouldFollowBottomLayout(opts) {
      if (mode !== "bottom") return false;
      return shouldFollowLayout({
        pinned,
        held,
        userDragging,
        settling,
        running: opts.running,
        composerResized: opts.composerResized,
        widthResized: opts.widthResized,
        mediaResized: opts.mediaResized,
        moved: opts.moved,
      });
    },
  };
}

const mediaLoadHandlers = new Set<() => void>();

export function registerTranscriptMediaLoad(handler: () => void): () => void {
  mediaLoadHandlers.add(handler);
  return () => {
    mediaLoadHandlers.delete(handler);
  };
}

export function notifyTranscriptMediaLoaded(): void {
  for (const handler of mediaLoadHandlers) handler();
}

export function createEndFollower(
  scrollToEnd: () => void,
  canFollow: () => boolean,
  delayMs = 16,
): { schedule: () => void; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    schedule() {
      scrollToEnd();
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (canFollow()) scrollToEnd();
      }, delayMs);
    },
    cancel() {
      clearTimeout(timer);
    },
  };
}
