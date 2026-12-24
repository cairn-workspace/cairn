import { cleanup, createMotion, effect, type GestureResponderEvent, reduceMotion, type ScrollEvent, type ScrollRef, signal, untracked, type ViewRef } from "nsh";
import { screensFromEnd } from "../lib/conversation-find";
import { createPlaceKeeper } from "../lib/place-keeper";
import { afterGrowth, endInView, endOffset, keepsHold, staysPinned } from "../lib/transcript-follow";
import { REVEAL_MS } from "./reveal";

const SETTLE_MS = 700;
const LAID_OUT_MS = 60;

export function createFollow(input: {
  page: () => string;
  rows: () => number;
  streaming: () => number;
  running: () => boolean;
}) {
  const paneHeight = signal(0);
  const dockHeight = signal(68);
  const farFromLatest = signal(false);
  const offset = signal(0);
  const motion = createMotion({ initial: { translateY: 0 } });
  let paneBottom = 0;
  let scroll: ScrollRef | undefined;
  let pinned = true;
  let held = false;
  let settling = false;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  let answerSettling = false;
  let last = { y: 0, height: 0 };
  let pressed = { at: 0, fromEnd: 0 };
  let foot = { width: -1, top: 0, dock: 68 };
  let glide = { from: 0, at: 0 };
  let knownRows = 0;
  let knownPage = "";

  const toEnd = (animated: boolean) => scroll?.scrollToEnd({ animated });
  const pin = () => {
    pinned = true;
    held = false;
  };
  const holdStill = () => {
    held = true;
    pinned = false;
    settling = false;
  };
  const place = createPlaceKeeper({
    at: () => last.y,
    moveTo: (y) => {
      last = { ...last, y };
      scroll?.scrollTo({ y, animated: false });
    },
  });
  const endAt = (top: number) => endOffset({ top, dock: untracked(dockHeight), viewport: untracked(paneHeight) });
  const easePage = (moved: number) => {
    if (moved === 0 || reduceMotion()) return;
    const left = Math.max(0, 1 - (Date.now() - glide.at) / REVEAL_MS);
    glide = { from: moved + glide.from * left * left, at: Date.now() };
    void motion.play({ keyframes: { translateY: [glide.from, 0] }, duration: REVEAL_MS, easing: "easeOut" });
  };

  effect(() => {
    const page = input.page();
    if (page === knownPage) return;
    knownPage = page;
    knownRows = 0;
    pin();
  });
  effect(() => {
    const rows = input.rows();
    const streaming = input.streaming();
    if (rows === 0 && streaming === 0) return;
    const opening = knownRows === 0;
    if (streaming > 0 || rows > knownRows) answerSettling = false;
    knownRows = rows + streaming;
    if (!pinned) return;
    settling = true;
    clearTimeout(settleTimer);
    settleTimer = setTimeout(() => {
      settling = false;
    }, SETTLE_MS);
    setTimeout(() => {
      if (pinned) toEnd(!opening);
    }, LAID_OUT_MS);
  });
  cleanup(() => clearTimeout(settleTimer));

  return {
    paneHeight,
    dockHeight,
    farFromLatest,
    offset,
    style: motion.style,
    pin,
    holdStill,
    answered: () => {
      answerSettling = true;
    },
    toLatest: () => {
      pin();
      toEnd(true);
    },
    boxOf: async (view: ViewRef | undefined) => {
      const [box, page] = await Promise.all([view?.measure(), scroll?.measure()]);
      return box && page ? { top: box.pagePosition.y - page.pagePosition.y, height: box.bounds.size.height } : null;
    },
    bringTo: (box: { top: number }, room: number) => {
      holdStill();
      scroll?.scrollTo({ y: Math.max(0, last.y + box.top - room), animated: true });
    },
    keepPlace: (load: () => Promise<unknown>) => {
      holdStill();
      return place.during(load);
    },
    onPane: (bounds: { height: number; bottom: number }) => {
      paneHeight.set(bounds.height);
      paneBottom = bounds.bottom;
    },
    onScroller: (ref: ScrollRef) => {
      scroll = ref;
    },
    onScroll: (e: ScrollEvent) => {
      const at = { offset: e.offset.y, viewport: e.size.height, content: e.contentSize.height };
      offset.set(at.offset);
      farFromLatest.set(screensFromEnd(at) > 1);
      const atEnd = endInView(at);
      if (atEnd === null) return;
      held = keepsHold(held, { atEnd, moved: at.offset - last.y });
      const now = { y: at.offset, height: at.content };
      const grew = now.height > last.height;
      pinned = !held && staysPinned(pinned, atEnd, last, now);
      last = now;
      if (!pinned || atEnd) settling = false;
      else if (grew && !settling) toEnd(false);
    },
    onPressDown: (e: GestureResponderEvent) => {
      pressed = { at: Date.now(), fromEnd: paneBottom - untracked(dockHeight) - e.nativeEvent.pageY };
    },
    onContentHeight: place.measured,
    onDock: (height: number, eased: boolean) => {
      const before = endAt(foot.top);
      dockHeight.set(height);
      if (eased && pinned) easePage(endAt(foot.top) - before);
    },
    onFoot: (bounds: { width: number; top: number }) => {
      const dock = untracked(dockHeight);
      const composerResized = dock !== foot.dock;
      const widthResized = foot.width >= 0 && bounds.width !== foot.width;
      const moved = bounds.top - foot.top;
      const scrolled = endAt(bounds.top) - endAt(foot.top);
      foot = { ...bounds, dock };
      if (!pinned) return;
      const inSight = moved !== 0 && Math.abs(moved) < untracked(paneHeight) / 2;
      const running = untracked(input.running);
      if (inSight && !composerResized && !widthResized && (answerSettling || running)) {
        toEnd(false);
        easePage(scrolled);
        return;
      }
      const move = moved > 0 ? afterGrowth(pressed, Date.now()) : settling || running || composerResized || widthResized ? "jump" : "stay";
      if (move !== "stay") toEnd(move === "glide");
    },
  };
}

export type Follow = ReturnType<typeof createFollow>;
