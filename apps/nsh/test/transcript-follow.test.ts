import { expect, test } from "nsh/test";
import { endInView, staysPinned } from "../src/lib/transcript-follow";

test("a hidden transcript says nothing about where its reader is", () => {
  expect(endInView({ offset: 1823, viewport: 820, content: 2643 })).toBe(true);
  expect(endInView({ offset: 900, viewport: 820, content: 2643 })).toBe(false);
  expect(endInView({ offset: 1823, viewport: 0, content: 2643 })).toBe(null);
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
