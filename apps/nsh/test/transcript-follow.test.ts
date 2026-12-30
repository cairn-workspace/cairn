import { expect, test } from "nsh/test";
import {
  createEndFollower,
  createTranscriptScrollState,
  endInView,
  endOffset,
  keepsHold,
  readerScrolledUp,
  shouldFollowLayout,
  staysPinned,
} from "../src/lib/transcript-follow";

test("a hidden transcript says nothing about where its reader is", () => {
  expect(endInView({ offset: 1823, viewport: 820, content: 2643 })).toBe(true);
  expect(endInView({ offset: 900, viewport: 820, content: 2643 })).toBe(false);
  expect(endInView({ offset: 1823, viewport: 0, content: 2643 })).toBe(null);
});

test("a touched reply stays where it is until its reader scrolls back to the end", () => {
  expect(keepsHold(true, { atEnd: true, moved: 0 })).toBe(true);
  expect(keepsHold(true, { atEnd: false, moved: 40 })).toBe(true);
  expect(keepsHold(true, { atEnd: true, moved: 40 })).toBe(false);
  expect(keepsHold(false, { atEnd: false, moved: 0 })).toBe(false);
});

test("only the reader scrolling up stops the conversation following its end, even while content grows", () => {
  const before = { y: 1000, height: 1800, viewport: 800 };
  expect(staysPinned(true, false, before, { y: 1000, height: 2100, viewport: 800 })).toBe(true);
  expect(staysPinned(true, false, before, { y: 700, height: 1500, viewport: 800 })).toBe(true);
  expect(staysPinned(true, false, before, { y: 700, height: 2000, viewport: 800 })).toBe(false);
  expect(staysPinned(true, false, before, { y: 700, height: 1800, viewport: 800 })).toBe(false);
  expect(staysPinned(false, false, before, { y: 1200, height: 2600, viewport: 800 })).toBe(false);
  expect(staysPinned(false, true, before, { y: 1000, height: 1800, viewport: 800 })).toBe(false);
  expect(
    staysPinned(false, true, { y: 700, height: 1800, viewport: 800 }, { y: 1000, height: 1800, viewport: 800 }),
  ).toBe(true);
});

test("small upward scroll inside near-end threshold unpins immediately while rubber-band and clamp stay pinned", () => {
  // Small upward ticks within 48px NEAR_END_PX (same height and growing height)
  const atBottom = { y: 1000, height: 1800, viewport: 800 };
  expect(readerScrolledUp(atBottom, { y: 992, height: 1800, viewport: 800 })).toBe(true);
  expect(staysPinned(true, true, atBottom, { y: 992, height: 1800, viewport: 800 })).toBe(false);
  expect(readerScrolledUp(atBottom, { y: 992, height: 1880, viewport: 800 })).toBe(true);
  expect(staysPinned(true, true, atBottom, { y: 992, height: 1880, viewport: 800 })).toBe(false);

  // Bottom rubber-band overscroll bounce back to maxScrollY (1030 -> 1015 -> 1000) stays pinned
  expect(readerScrolledUp({ y: 1030, height: 1800, viewport: 800 }, { y: 1015, height: 1800, viewport: 800 })).toBe(false);
  expect(staysPinned(true, true, { y: 1030, height: 1800, viewport: 800 }, { y: 1000, height: 1800, viewport: 800 })).toBe(true);

  // Content shrink clamping and viewport growth clamping stay pinned
  expect(readerScrolledUp({ y: 1000, height: 1800, viewport: 800 }, { y: 700, height: 1500, viewport: 800 })).toBe(false);
  expect(staysPinned(true, true, { y: 1000, height: 1800, viewport: 800 }, { y: 700, height: 1500, viewport: 800 })).toBe(true);
  expect(readerScrolledUp({ y: 1000, height: 1800, viewport: 800 }, { y: 800, height: 1800, viewport: 1000 })).toBe(false);
  expect(staysPinned(true, true, { y: 1000, height: 1800, viewport: 800 }, { y: 800, height: 1800, viewport: 1000 })).toBe(true);

  // Content shrink bringing an unpinned viewport within near-end without scrolling down stays unpinned
  expect(staysPinned(false, true, { y: 980, height: 2200, viewport: 800 }, { y: 980, height: 1800, viewport: 800 })).toBe(false);
});

test("a page that fits does not move when its rows do, and one that overflows moves by what the scroll does", () => {
  const end = (top: number) => endOffset({ top, dock: 112, viewport: 700 });
  expect(end(320) - end(420)).toBe(0);
  expect(end(900) - end(1000)).toBe(-100);
  expect(end(560) - end(660)).toBe(-80);
});

test("an idle conversation does not jump to end when content height changes from a disclosure toggle", () => {
  expect(
    shouldFollowLayout({
      pinned: true,
      held: false,
      settling: false,
      running: false,
      composerResized: false,
      widthResized: false,
      moved: 180,
    }),
  ).toBe(false);
  expect(
    shouldFollowLayout({
      pinned: true,
      held: false,
      settling: true,
      running: false,
      composerResized: false,
      widthResized: false,
      moved: 180,
    }),
  ).toBe(true);
  expect(
    shouldFollowLayout({
      pinned: true,
      held: false,
      settling: false,
      running: true,
      composerResized: false,
      widthResized: false,
      moved: 180,
    }),
  ).toBe(true);
  expect(
    shouldFollowLayout({
      pinned: true,
      held: false,
      settling: true,
      running: true,
      composerResized: true,
      widthResized: true,
      userDragging: true,
      moved: 180,
    }),
  ).toBe(false);
  expect(
    shouldFollowLayout({
      pinned: false,
      held: false,
      settling: false,
      running: false,
      composerResized: false,
      widthResized: false,
      moved: 180,
    }),
  ).toBe(false);
  expect(
    shouldFollowLayout({
      pinned: true,
      held: true,
      settling: true,
      running: true,
      composerResized: true,
      widthResized: true,
      moved: 180,
    }),
  ).toBe(false);
  expect(
    shouldFollowLayout({
      pinned: true,
      held: false,
      settling: false,
      running: false,
      composerResized: false,
      widthResized: false,
      moved: 0,
    }),
  ).toBe(false);
  expect(
    shouldFollowLayout({
      pinned: true,
      held: false,
      settling: false,
      running: false,
      composerResized: true,
      widthResized: false,
      moved: -24,
    }),
  ).toBe(true);
});

test("bottom controller detaches on concurrent scroll-up + growth, suppresses stale echo, ignores short viewport wheel-up, and guards drag", () => {
  const ctrl = createTranscriptScrollState("bottom");
  ctrl.onScroll({
    offsetY: 1000,
    viewportHeight: 800,
    contentHeight: 1800,
    farFromLatest: false,
    hasEarlier: false,
    earlierLoading: false,
    earlierError: false,
    running: true,
  });
  expect(ctrl.snapshot().pinned).toBe(true);

  // Concurrent scroll up (-20px) + content growth (+120px)
  const upDuringGrow = ctrl.onScroll({
    offsetY: 980,
    viewportHeight: 800,
    contentHeight: 1920,
    farFromLatest: false,
    hasEarlier: false,
    earlierLoading: false,
    earlierError: false,
    running: true,
  });
  expect(ctrl.snapshot().pinned).toBe(false);
  expect(ctrl.snapshot().held).toBe(true);
  expect(upDuringGrow.grewWhilePinnedBottom).toBe(false);
  expect(upDuringGrow.cancelEndFollow).toBe(true);

  // Subsequent growth does not re-pin or request follow
  const growWhileUp = ctrl.onScroll({
    offsetY: 980,
    viewportHeight: 800,
    contentHeight: 2200,
    farFromLatest: false,
    hasEarlier: false,
    earlierLoading: false,
    earlierError: false,
    running: true,
  });
  expect(growWhileUp.grewWhilePinnedBottom).toBe(false);
  expect(ctrl.snapshot().pinned).toBe(false);

  // Stale programmatic scrollToEnd echo after onUserScrollUp must NOT clear hold / re-pin
  ctrl.onJumpToLatest();
  ctrl.onScroll({
    offsetY: 1400,
    viewportHeight: 800,
    contentHeight: 2200,
    farFromLatest: false,
    hasEarlier: false,
    earlierLoading: false,
    earlierError: false,
    running: true,
  });
  ctrl.noteContentHeight(2400);
  ctrl.noteProgrammaticScrollToEnd();
  expect(ctrl.onUserScrollUp()).toBe(true);
  expect(ctrl.snapshot().pinned).toBe(false);
  expect(ctrl.snapshot().held).toBe(true);
  ctrl.onScroll({
    offsetY: 1600,
    viewportHeight: 800,
    contentHeight: 2400,
    farFromLatest: false,
    hasEarlier: false,
    earlierLoading: false,
    earlierError: false,
    running: true,
  });
  expect(ctrl.snapshot().pinned).toBe(false);
  expect(ctrl.snapshot().held).toBe(true);

  // Real upward scroll settles below bottom; then explicit downward scroll to end re-pins cleanly
  ctrl.onScroll({
    offsetY: 1550,
    viewportHeight: 800,
    contentHeight: 2400,
    farFromLatest: false,
    hasEarlier: false,
    earlierLoading: false,
    earlierError: false,
    running: true,
  });
  expect(ctrl.snapshot().pinned).toBe(false);
  ctrl.onUserScrollDown();
  ctrl.onScroll({
    offsetY: 1600,
    viewportHeight: 800,
    contentHeight: 2400,
    farFromLatest: false,
    hasEarlier: false,
    earlierLoading: false,
    earlierError: false,
    running: true,
  });
  expect(ctrl.snapshot().pinned).toBe(true);
  expect(ctrl.snapshot().held).toBe(false);

  // Dragging suppresses follow without losing pin once released at end
  ctrl.onUserDragStart();
  expect(ctrl.snapshot().userDragging).toBe(true);
  expect(
    ctrl.shouldFollowBottomLayout({
      running: true,
      composerResized: false,
      widthResized: false,
      moved: 100,
    }),
  ).toBe(false);
  const growDuringDrag = ctrl.onScroll({
    offsetY: 1600,
    viewportHeight: 800,
    contentHeight: 2500,
    farFromLatest: false,
    hasEarlier: false,
    earlierLoading: false,
    earlierError: false,
    running: true,
  });
  expect(growDuringDrag.grewWhilePinnedBottom).toBe(false);
  ctrl.onUserDragEnd();
  expect(ctrl.snapshot().userDragging).toBe(false);

  // Short non-overflowing viewport ignores onUserScrollUp
  const shortCtrl = createTranscriptScrollState("bottom");
  shortCtrl.noteViewportHeight(800);
  shortCtrl.noteContentHeight(500);
  expect(shortCtrl.onUserScrollUp()).toBe(false);
  expect(shortCtrl.snapshot().pinned).toBe(true);
  expect(shortCtrl.snapshot().held).toBe(false);
});

test("top-of-reply keeps anchor when programmatic scroll lands at targetY", () => {
  const worker = createTranscriptScrollState("top-of-reply");
  worker.onScroll({
    offsetY: 900,
    viewportHeight: 600,
    contentHeight: 1800,
    farFromLatest: false,
    hasEarlier: false,
    earlierLoading: false,
    earlierError: false,
    running: true,
  });
  expect(worker.onReplyKey("reply-1").shouldAnchorReplyTop).toBe(true);
  worker.noteProgrammaticScrollTo(700);
  worker.onScroll({
    offsetY: 701,
    viewportHeight: 600,
    contentHeight: 1800,
    farFromLatest: false,
    hasEarlier: false,
    earlierLoading: false,
    earlierError: false,
    running: true,
  });
  expect(worker.snapshot().pinned).toBe(true);
  expect(worker.snapshot().held).toBe(false);
  expect(worker.snapshot().anchoredReplyKey).toBe("reply-1");
});

test("end follower scrolls immediately and once more after layout settles unless cancelled", async () => {
  let calls = 0;
  let pinned = true;
  const follower = createEndFollower(() => {
    calls += 1;
  }, () => pinned, 5);
  follower.schedule();
  expect(calls).toBe(1);
  await new Promise((r) => setTimeout(r, 20));
  expect(calls).toBe(2);
  pinned = false;
  follower.schedule();
  expect(calls).toBe(3);
  await new Promise((r) => setTimeout(r, 20));
  expect(calls).toBe(3);
  pinned = true;
  follower.schedule();
  follower.cancel();
  await new Promise((r) => setTimeout(r, 20));
  expect(calls).toBe(4);
});

test("an idle pinned conversation follows when an attachment picture loads and grows layout", () => {
  expect(
    shouldFollowLayout({
      pinned: true,
      held: false,
      settling: false,
      running: false,
      composerResized: false,
      widthResized: false,
      mediaResized: true,
      moved: 113,
    }),
  ).toBe(true);
  expect(
    shouldFollowLayout({
      pinned: false,
      held: false,
      settling: false,
      running: false,
      composerResized: false,
      widthResized: false,
      mediaResized: true,
      moved: 113,
    }),
  ).toBe(false);
  expect(
    shouldFollowLayout({
      pinned: true,
      held: true,
      settling: false,
      running: false,
      composerResized: false,
      widthResized: false,
      mediaResized: true,
      moved: 113,
    }),
  ).toBe(false);
});

test("seeded randomized interleaving preserves pin/hold/media-load invariants across isolated sibling controllers", () => {
  let seed = 0x6749a1b3;
  const next = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000;
  };

  const ctrlA = createTranscriptScrollState("bottom");
  const ctrlB = createTranscriptScrollState("bottom");
  const ctrlWorker = createTranscriptScrollState("top-of-reply");

  // Seed overflowing content
  const vp = 800;
  let contentA = 2000;
  let offsetA = 1200;
  ctrlA.onScroll({
    offsetY: offsetA,
    viewportHeight: vp,
    contentHeight: contentA,
    farFromLatest: false,
    hasEarlier: false,
    earlierLoading: false,
    earlierError: false,
    running: true,
  });
  ctrlB.onScroll({
    offsetY: 1200,
    viewportHeight: vp,
    contentHeight: 2000,
    farFromLatest: false,
    hasEarlier: false,
    earlierLoading: false,
    earlierError: false,
    running: true,
  });
  ctrlWorker.onScroll({
    offsetY: 400,
    viewportHeight: vp,
    contentHeight: 2000,
    farFromLatest: false,
    hasEarlier: false,
    earlierLoading: false,
    earlierError: false,
    running: true,
  });
  const snapBInit = ctrlB.snapshot();
  const snapWorkerInit = ctrlWorker.snapshot();

  for (let step = 0; step < 300; step++) {
    const roll = next();
    const prevSnap = ctrlA.snapshot();
    if (roll < 0.14) {
      // Stream growth + small/large upward scroll simultaneously
      const grow = Math.floor(next() * 140) + 1;
      const up = Math.floor(next() * 120) + 2;
      contentA += grow;
      offsetA = Math.max(0, offsetA - up);
      const res = ctrlA.onScroll({
        offsetY: offsetA,
        viewportHeight: vp,
        contentHeight: contentA,
        farFromLatest: contentA - vp - offsetA > vp,
        hasEarlier: false,
        earlierLoading: false,
        earlierError: false,
        running: true,
      });
      expect(ctrlA.snapshot().pinned).toBe(false);
      expect(ctrlA.snapshot().held).toBe(true);
      expect(res.grewWhilePinnedBottom).toBe(false);
    } else if (roll < 0.28) {
      // Wheel up while possibly having programmatic follow pending
      const hadPendingFollow = next() < 0.5;
      if (hadPendingFollow) ctrlA.noteProgrammaticScrollToEnd();
      const didDetach = ctrlA.onUserScrollUp();
      expect(didDetach).toBe(true);
      expect(ctrlA.snapshot().pinned).toBe(false);
      expect(ctrlA.snapshot().held).toBe(true);
      if (hadPendingFollow) {
        // Stale programmatic echo arrives with moved > 1 at end and must NOT re-pin
        offsetA = contentA - vp;
        ctrlA.onScroll({
          offsetY: offsetA,
          viewportHeight: vp,
          contentHeight: contentA,
          farFromLatest: false,
          hasEarlier: false,
          earlierLoading: false,
          earlierError: false,
          running: true,
        });
        expect(ctrlA.snapshot().pinned).toBe(false);
        expect(ctrlA.snapshot().held).toBe(true);
      }
    } else if (roll < 0.4) {
      // Explicit wheel down and scroll to end re-pins whenever offset actually advances down
      const prevOffset = ctrlA.snapshot().lastOffsetY;
      const wasHeld = ctrlA.snapshot().held;
      ctrlA.onUserScrollDown();
      offsetA = contentA - vp;
      ctrlA.onScroll({
        offsetY: offsetA,
        viewportHeight: vp,
        contentHeight: contentA,
        farFromLatest: false,
        hasEarlier: false,
        earlierLoading: false,
        earlierError: false,
        running: true,
      });
      if (offsetA - prevOffset > 1) {
        expect(ctrlA.snapshot().pinned).toBe(true);
        expect(ctrlA.snapshot().held).toBe(false);
      } else {
        expect(ctrlA.snapshot().held).toBe(wasHeld);
      }
    } else if (roll < 0.52) {
      // Rubber-band bounce at bottom preserves pin state
      const maxY = contentA - vp;
      ctrlA.onScroll({
        offsetY: maxY + 30,
        viewportHeight: vp,
        contentHeight: contentA,
        farFromLatest: false,
        hasEarlier: false,
        earlierLoading: false,
        earlierError: false,
        running: true,
      });
      const afterOver = ctrlA.snapshot();
      ctrlA.onScroll({
        offsetY: maxY,
        viewportHeight: vp,
        contentHeight: contentA,
        farFromLatest: false,
        hasEarlier: false,
        earlierLoading: false,
        earlierError: false,
        running: true,
      });
      expect(ctrlA.snapshot().pinned).toBe(afterOver.pinned);
      offsetA = maxY;
    } else if (roll < 0.62) {
      // Content shrink clamped at maxScrollY
      contentA = Math.max(vp + 100, contentA - 120);
      const maxY = contentA - vp;
      const before = { y: offsetA, height: prevSnap.lastContentHeight, viewport: vp };
      offsetA = Math.min(offsetA, maxY);
      const expectedUp = readerScrolledUp(before, { y: offsetA, height: contentA, viewport: vp });
      expect(expectedUp).toBe(false);
      ctrlA.onScroll({
        offsetY: offsetA,
        viewportHeight: vp,
        contentHeight: contentA,
        farFromLatest: false,
        hasEarlier: false,
        earlierLoading: false,
        earlierError: false,
        running: false,
      });
    } else if (roll < 0.72) {
      ctrlA.onUserDragStart();
      expect(
        ctrlA.shouldFollowBottomLayout({
          running: true,
          composerResized: false,
          widthResized: false,
          moved: 100,
        }),
      ).toBe(false);
      ctrlA.onUserDragEnd();
    } else if (roll < 0.82) {
      ctrlA.onTraceHold();
      expect(ctrlA.snapshot().held).toBe(true);
      expect(ctrlA.snapshot().pinned).toBe(false);
    } else if (roll < 0.9) {
      ctrlA.onSend();
      expect(ctrlA.snapshot().pinned).toBe(true);
      expect(ctrlA.snapshot().held).toBe(false);
    } else {
      ctrlA.onJumpToLatest();
      expect(ctrlA.snapshot().pinned).toBe(true);
      expect(ctrlA.snapshot().held).toBe(false);
    }

    // Invariant: unpinned/held/dragging controllers never follow bottom layout
    const cur = ctrlA.snapshot();
    if (!cur.pinned || cur.held || cur.userDragging) {
      expect(
        ctrlA.shouldFollowBottomLayout({
          running: true,
          composerResized: true,
          widthResized: true,
          mediaResized: true,
          moved: 120,
        }),
      ).toBe(false);
    }

    // Strict sibling isolation
    expect(ctrlB.snapshot()).toEqual(snapBInit);
    expect(ctrlWorker.snapshot()).toEqual(snapWorkerInit);
  }
});

test("worker bottom mode suppresses programmatic echo after upward detach during grewWhilePinnedBottom", () => {
  const worker = createTranscriptScrollState("bottom");

  // Initial pinned state at bottom
  worker.onScroll({
    offsetY: 200,
    viewportHeight: 400,
    contentHeight: 600,
    farFromLatest: false,
    hasEarlier: false,
    earlierLoading: false,
    earlierError: false,
    running: true,
  });

  // Streaming grows content while pinned; scroller triggers noteProgrammaticScrollToEnd()
  const grew = worker.onScroll({
    offsetY: 200,
    viewportHeight: 400,
    contentHeight: 1000,
    farFromLatest: true,
    hasEarlier: false,
    earlierLoading: false,
    earlierError: false,
    running: true,
  });
  expect(grew.grewWhilePinnedBottom).toBe(true);
  worker.noteProgrammaticScrollToEnd();

  // Reader immediately scrolls up before the programmatic scrollToEnd echo arrives
  expect(worker.onUserScrollUp()).toBe(true);
  expect(worker.snapshot().pinned).toBe(false);
  expect(worker.snapshot().held).toBe(true);

  // Stale programmatic echo lands at bottom; must not clear hold or re-pin
  const echo = worker.onScroll({
    offsetY: 600,
    viewportHeight: 400,
    contentHeight: 1000,
    farFromLatest: false,
    hasEarlier: false,
    earlierLoading: false,
    earlierError: false,
    running: true,
  });
  expect(echo.grewWhilePinnedBottom).toBe(false);
  expect(worker.snapshot().pinned).toBe(false);
  expect(worker.snapshot().held).toBe(true);

  // Further streaming growth must not trigger grewWhilePinnedBottom
  const laterGrowth = worker.onScroll({
    offsetY: 600,
    viewportHeight: 400,
    contentHeight: 1500,
    farFromLatest: true,
    hasEarlier: false,
    earlierLoading: false,
    earlierError: false,
    running: true,
  });
  expect(laterGrowth.grewWhilePinnedBottom).toBe(false);
  expect(worker.snapshot().pinned).toBe(false);
  expect(worker.snapshot().held).toBe(true);
});
