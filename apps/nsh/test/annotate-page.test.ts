import { expect, test } from "nsh/test";
import { annotationEvent } from "../src/lib/annotate-page";
import { composerTextDoc, composerTextEnd } from "../src/lib/composer-doc";

const say = (message: Record<string, unknown>) => annotationEvent(JSON.stringify({ type: "cairn:annotate", ...message }));
const RECT = { x: 1, y: 2, width: 3, height: 4 };

test("only well-formed messages of the annotate layer count", () => {
  expect(say({ kind: "leave" })).toEqual({ kind: "leave" });
  expect(say({ kind: "open", id: "n1", rect: RECT })).toEqual({ kind: "open", id: "n1", rect: RECT });
  expect(annotationEvent("not json")).toBe(null);
  expect(annotationEvent(JSON.stringify({ kind: "leave" }))).toBe(null);
  expect(say({ kind: "open", id: "n1", rect: { x: "1" } })).toBe(null);
  expect(say({ kind: "pick", id: "p", rect: RECT, anchor: { kind: "elsewhere" } })).toBe(null);
  expect(say({ kind: "crop", id: "p", dataUrl: "data:text/html,x" })).toBe(null);
});

test("words put into a box leave the caret behind them", () => {
  expect(composerTextEnd(composerTextDoc(""))).toBe(1);
  expect(composerTextEnd(composerTextDoc("smaller"))).toBe(8);
  expect(composerTextEnd(composerTextDoc("a\nbc"))).toBe(6);
});
