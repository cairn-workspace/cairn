import { expect, test } from "nsh/test";
import { diffWords, wordDiff } from "../src/lib/reply-ui/word-diff";

test("an added run is one highlight with round ends, however many words it wraps over", () => {
  const added = diffWords(wordDiff("we ship today", "we ship a small fix today")).filter((word) => word.kind === "added");
  expect(added.length).toBeGreaterThan(2);
  expect(added.map((word) => word.first)).toEqual(added.map((_, index) => index === 0));
  expect(added.map((word) => word.last)).toEqual(added.map((_, index) => index === added.length - 1));
});
