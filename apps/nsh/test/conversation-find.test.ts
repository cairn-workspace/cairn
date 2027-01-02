import { expect, test } from "nsh/test";
import { hitsIn, matchesSelectionMarkKey, rangesOf, screensFromEnd, selectionMarkRange, stepHit } from "../src/lib/conversation-find";

test("ranges ignore case, keep UTF-16 offsets and treat the query as plain text", () => {
  expect(rangesOf("Done, then done", "done")).toEqual([
    { start: 0, end: 4 },
    { start: 11, end: 15 },
  ]);
  expect(rangesOf("🚀 发布 v1.2 和 v142", "v1.2")).toEqual([{ start: 6, end: 10 }]);
  expect(rangesOf("a(b", "(")).toEqual([{ start: 1, end: 2 }]);
});

test("an empty or blank query finds nothing", () => {
  expect(rangesOf("a b", "")).toEqual([]);
  expect(rangesOf("a b", " ")).toEqual([]);
});

test("hits follow the order of the conversation and stepping wraps around", () => {
  const hits = hitsIn([{ key: "m1", text: "发布" }, { key: "m2", text: "没有" }, { key: "m3", text: "先发布，再发布" }], "发布");
  expect(hits.map((h) => h.key)).toEqual(["m1", "m3", "m3"]);
  expect(stepHit(2, 1, 3)).toBe(0);
  expect(stepHit(0, -1, 3)).toBe(2);
  expect(stepHit(0, 1, 0)).toBe(0);
});

test("distance from the newest message is counted in screens", () => {
  expect(screensFromEnd({ offset: 2000, viewport: 800, content: 2800 })).toBe(0);
  expect(screensFromEnd({ offset: 0, viewport: 800, content: 2800 })).toBe(2.5);
  expect(screensFromEnd({ offset: 0, viewport: 0, content: 2800 })).toBe(0);
});


test("selectionMarkRange locates exact and whitespace-normalized selections", () => {
  expect(selectionMarkRange("Keep these words marked while replying.", "these words")).toEqual({ start: 5, end: 16 });
  expect(selectionMarkRange("First line\n\nsecond line", "line second")).toEqual({ start: 6, end: 18 });
  expect(selectionMarkRange("Cost is (100+20)", "(100+20)")).toEqual({ start: 8, end: 16 });
  expect(selectionMarkRange("Hello world", "")).toBeNull();
  expect(selectionMarkRange("Hello world", "   ")).toBeNull();
  expect(selectionMarkRange("Hello world", "missing")).toBeNull();
});

test("matchesSelectionMarkKey scopes mark to exact user message or reply part prefix", () => {
  expect(matchesSelectionMarkKey("u1", "u1")).toBe(true);
  expect(matchesSelectionMarkKey("a1:text-0", "a1")).toBe(true);
  expect(matchesSelectionMarkKey("a10:text-0", "a1")).toBe(false);
  expect(matchesSelectionMarkKey("u2", "u1")).toBe(false);
  expect(matchesSelectionMarkKey(undefined, "u1")).toBe(false);
  expect(matchesSelectionMarkKey("a1:text-0", undefined)).toBe(true);
});
