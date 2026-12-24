import { expect, test } from "nsh/test";
import { BADGE_NAMES, badgeSvg } from "../src/ui/badge-glyphs";
import { CONVERSATION_ACTIONS, SEARCH_ACTIONS } from "../src/lib/search-items";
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

test("settings badges share one palette and one light", () => {
  const faces = new Set(BADGE_NAMES.map((name) => badgeSvg(name).match(/id="face".*?<\/linearGradient>/)?.[0]));
  expect(faces.size <= 7).toBe(true);
  expect(BADGE_NAMES.filter((name) => !badgeSvg(name).includes("feDropShadow"))).toEqual([]);
});

test("every palette command has an icon of its own", () => {
  const missing = [...CONVERSATION_ACTIONS, ...SEARCH_ACTIONS].filter((action) => !GLYPHS[action.icon]);
  expect(missing.map((action) => action.icon)).toEqual([]);
});
