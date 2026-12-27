import { expect, test } from "nsh/test";
import { createEndFollower, endInView, endOffset, keepsHold, shouldFollowLayout, staysPinned } from "../src/lib/transcript-follow";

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

test("only the reader scrolling up stops the conversation following its end", () => {
  const before = { y: 1000, height: 1800 };
  expect(staysPinned(true, false, before, { y: 1000, height: 2100 })).toBe(true);
  expect(staysPinned(true, false, before, { y: 700, height: 1500 })).toBe(true);
  expect(staysPinned(true, false, before, { y: 700, height: 2000 })).toBe(true);
  expect(staysPinned(true, false, before, { y: 700, height: 1800 })).toBe(false);
  expect(staysPinned(false, false, before, { y: 1200, height: 2600 })).toBe(false);
  expect(staysPinned(false, true, before, { y: 1000, height: 1800 })).toBe(true);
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

test("seeded randomized interleaving preserves pin/hold/media-load invariants", () => {
  let seed = 0x6749a1b3;
  const next = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  let pinned = true;
  let held = false;
  let settling = false;
  let running = false;
  let mediaResized = false;
  let last = { y: 1000, height: 1800 };

  for (let step = 0; step < 200; step++) {
    const roll = next();
    if (roll < 0.2) {
      const now = { y: Math.max(0, last.y - 120), height: last.height };
      pinned = !held && staysPinned(pinned, false, last, now);
      last = now;
      settling = false;
    } else if (roll < 0.4) {
      const now = { y: last.height - 800, height: last.height };
      held = keepsHold(held, { atEnd: true, moved: now.y - last.y });
      pinned = !held && staysPinned(pinned, true, last, now);
      last = now;
      settling = false;
    } else if (roll < 0.55) {
      held = true;
      pinned = false;
      settling = false;
      mediaResized = false;
    } else if (roll < 0.75) {
      mediaResized = true;
      const followed = shouldFollowLayout({
        pinned,
        held,
        settling,
        running,
        composerResized: false,
        widthResized: false,
        mediaResized,
        moved: 113,
      });
      expect(followed).toBe(pinned && !held);
      mediaResized = false;
    } else {
      running = next() < 0.5;
      const followed = shouldFollowLayout({
        pinned,
        held,
        settling: false,
        running,
        composerResized: false,
        widthResized: false,
        mediaResized: false,
        moved: 180,
      });
      expect(followed).toBe(pinned && !held && running);
    }
  }
});
