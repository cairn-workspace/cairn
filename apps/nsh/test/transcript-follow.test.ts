import { expect, test } from "nsh/test";
import { endInView, keepsHold } from "../src/lib/transcript-follow";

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
