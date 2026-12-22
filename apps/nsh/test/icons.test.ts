import { expect, test } from "nsh/test";
import { badgeGlyphUri } from "../src/ui/badge-glyphs";
import { GLYPHS } from "../src/ui/glyph-registry";

test("every icon is drawn on one 16 grid with one stroke weight", () => {
  const LUCIDE_ON_16 = 'scale(0.6666666666666666)" fill="none" stroke="currentColor" stroke-width="2.25"';
  const odd = Object.entries(GLYPHS).filter(([name, body]) => {
    if (name.endsWith("-20")) return !body.includes('stroke-width="1.2"');
    if (body.startsWith("<g transform")) return !body.includes(LUCIDE_ON_16);
    return [...body.matchAll(/stroke-width="([\d.]+)"/g)].some(([, width]) => width !== "1.5" && width !== "2");
  });
  expect(odd.map(([name]) => name)).toEqual([]);
});

test("every icon takes the ink it is given", () => {
  const fixed = Object.entries(GLYPHS).filter(([, body]) => /(?:fill|stroke)="#/.test(body) || !body.includes("currentColor"));
  expect(fixed.map(([name]) => name)).toEqual([]);
});

test("a badge glyph is a whole picture", () => {
  expect(decodeURIComponent(badgeGlyphUri("clock", ["#fff", "#eee"], "#123456"))).toContain("#123456");
});
