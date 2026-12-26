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
