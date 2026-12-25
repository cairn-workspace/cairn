import { expect, test } from "nsh/test";
import { endInView, endOffset, followsGrowth, keepsHold, keepsSettling, staysPinned } from "../src/lib/transcript-follow";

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

test("reaching the end does not stop the follow while the page is still being laid out", () => {
  expect(keepsSettling(true, { pinned: true, atEnd: true })).toBe(true);
  expect(keepsSettling(true, { pinned: false, atEnd: false })).toBe(false);
  expect(keepsSettling(false, { pinned: true, atEnd: true })).toBe(false);
});

test("a picture that loads after the page first reached its end keeps the end in view", () => {
  const page = { pinned: true, grew: true, atEnd: false, settling: true, reached: true };
  expect(followsGrowth(page)).toBe(true);
  expect(followsGrowth({ ...page, reached: false })).toBe(false);
  expect(followsGrowth({ ...page, pinned: false })).toBe(false);
  expect(followsGrowth({ ...page, settling: false, reached: false })).toBe(true);
});
