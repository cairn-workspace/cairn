import { expect, test } from "nsh/test";
import { type UiHost, runScripts } from "../src/lib/reply-ui/evaluate";
import { fade, glowOf, turned } from "../src/lib/reply-ui/drawing";
import { UiView } from "../src/lib/reply-ui/element";
import { readUiBlock, type UiElement } from "../src/lib/reply-ui/parse";

const host: UiHost = { state: (_, initial) => [initial(), () => {}], ask: () => {} };

const filterOf = (inside: string) => {
  const node = readUiBlock(`<filter id="f">${inside}</filter>`, 0).node as UiElement;
  return new Map([["f", new UiView(node, runScripts([], host))]]);
};

test("a colour keeps its hue and takes on the opacity it is given", () => {
  expect(fade("#ffffff", 0.5)).toBe("#ffffff80");
  expect(fade("#fff", 0)).toBe("#ffffff00");
  expect(fade("#00000080", 0.5)).toBe("#00000040");
  expect(fade("white", 0.5)).toBe("#ffffff80");
  expect(fade("rgba(1, 2, 3, 0.5)", 0.5)).toBe("rgba(1,2,3,0.25)");
  expect(fade("#123456", 1)).toBe("#123456");
});

test("a shadow is read from an SVG filter and from a CSS one", () => {
  const filters = filterOf('<feDropShadow dx="0" dy="14" stdDeviation="10" floodColor="#000000" floodOpacity="0.5" />');
  expect(glowOf("url(#f)", filters)).toEqual({ kind: "shadow", dx: 0, dy: 14, spread: 10, color: "#00000080" });
  expect(glowOf("drop-shadow(0 8px 16px rgba(0, 0, 0, 0.3))", new Map())).toEqual({ kind: "shadow", dx: 0, dy: 8, spread: 8, color: "rgba(0, 0, 0, 0.3)" });
});

test("a blur is read from both, and an unknown filter draws the shape plainly", () => {
  expect(glowOf("url(#f)", filterOf('<feGaussianBlur stdDeviation="30" />'))?.spread).toBe(30);
  expect(glowOf("blur(4px)", new Map())?.kind).toBe("blur");
  expect(glowOf("url(#missing)", new Map())).toBe(null);
  expect(glowOf(undefined, new Map())).toBe(null);
});

test("a shadow grows, shrinks and turns with the group it is in", () => {
  expect(turned([2, 0, 0, 2], "translate(9 9) scale(0.5)")).toEqual([1, 0, 0, 1]);
  expect(turned([1, 0, 0, 1], "scale(2 3)")).toEqual([2, 0, 0, 3]);
  expect(turned([1, 0, 0, 1], "rotate(90)").map(Math.round)).toEqual([0, 1, -1, 0]);
  expect(turned([1, 0, 0, 1], undefined)).toEqual([1, 0, 0, 1]);
});
