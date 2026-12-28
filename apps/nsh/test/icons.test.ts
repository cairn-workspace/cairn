import { expect, test } from "nsh/test";
import { PROJECT_ICONS } from "../../../packages/shared/src/records/project-icons";
import { CONVERSATION_ACTIONS, SEARCH_ACTIONS } from "../src/lib/search-items";
import { BADGE_NAMES, badgeSvg } from "../src/ui/badge-glyphs";
import { GLYPHS } from "../src/ui/glyph-registry";
import { ICON_SPECS, sfSymbolFor } from "../src/ui/icon-registry";
import { HARDWARE_FALLBACK_KINDS, resolveIconRender } from "../src/ui/icons";

test("every icon is drawn on one unified 16 grid with one stroke weight", () => {
  const LUCIDE_ON_16 = 'scale(0.6666666666666666)" fill="none" stroke="currentColor" stroke-width="2.25"';
  const LUCIDE_THIN_20 = 'scale(0.6666666666666666)" fill="none" stroke="currentColor" stroke-width="1.8"';
  const LUCIDE_FILLED = 'scale(0.6666666666666666)" fill="currentColor" stroke="currentColor" stroke-width="2.25"';
  const odd = Object.entries(GLYPHS).filter(([name, body]) => {
    if (name.endsWith("-20")) return !body.includes(LUCIDE_THIN_20);
    if (ICON_SPECS[name]?.filled) return !body.includes(LUCIDE_FILLED);
    return !body.includes(LUCIDE_ON_16);
  });
  expect(odd.map(([name]) => name)).toEqual([]);
});

test("every icon takes the ink it is given", () => {
  const fixed = Object.entries(GLYPHS).filter(([, body]) => /(?:fill|stroke)="#/.test(body) || !body.includes("currentColor"));
  expect(fixed.map(([name]) => name)).toEqual([]);
});

test("every UI and project icon resolves cleanly on Apple SF Symbols and non-Apple Lucide", () => {
  const specKeys = Object.keys(ICON_SPECS).sort();
  const glyphKeys = Object.keys(GLYPHS).sort();
  expect(glyphKeys).toEqual(specKeys);

  const missingProject = PROJECT_ICONS.filter((name) => !ICON_SPECS[name] || !GLYPHS[name]);
  expect(missingProject).toEqual([]);

  const missingActions = [...CONVERSATION_ACTIONS, ...SEARCH_ACTIONS].filter((action) => !ICON_SPECS[action.icon] || !GLYPHS[action.icon]);
  expect(missingActions.map((action) => action.icon)).toEqual([]);

  const invalidSpecs = Object.entries(ICON_SPECS).filter(
    ([, spec]) => !spec.sfSymbol.trim() || !spec.lucide.trim(),
  );
  expect(invalidSpecs.map(([name]) => name)).toEqual([]);

  expect(sfSymbolFor("copy")).toBe("doc.on.doc");
  expect(sfSymbolFor("check")).toBe("checkmark");
});

test("resolveIconRender picks SF Symbol on Apple and Lucide on non-Apple", () => {
  const sampleTemplate = "data:image/png;base64,AAAA";
  const macRes = resolveIconRender("copy", { os: "macos", ink: "#1d1d1f", sfTemplate: sampleTemplate });
  expect(macRes.kind).toBe("sf-symbol");
  expect(macRes.sfSymbol).toBe("doc.on.doc");
  expect(macRes.tintColor).toBe("#1d1d1f");

  const linuxRes = resolveIconRender("copy", { os: "linux", ink: "#1d1d1f", sfTemplate: sampleTemplate });
  expect(linuxRes.kind).toBe("lucide");
  expect(linuxRes.tintColor).toBeUndefined();
  expect(linuxRes.src.startsWith("data:image/svg+xml,")).toBe(true);

  const winRes = resolveIconRender("folder", { os: "windows", ink: "#f5f5f7" });
  expect(winRes.kind).toBe("lucide");
  expect(winRes.src.startsWith("data:image/svg+xml,")).toBe(true);
});

test("hardware fallback SVGs cover Mac Studio and MacBook Air for cross-platform consistency", () => {
  expect(HARDWARE_FALLBACK_KINDS.has("mac-studio")).toBe(true);
  expect(HARDWARE_FALLBACK_KINDS.has("macbook-air")).toBe(true);
});

test("settings badges share one palette and one light", () => {
  const faces = new Set(BADGE_NAMES.map((name) => badgeSvg(name).match(/id="face".*?<\/linearGradient>/)?.[0]));
  expect(faces.size <= 7).toBe(true);
  expect(BADGE_NAMES.filter((name) => !badgeSvg(name).includes("feDropShadow"))).toEqual([]);
});
