import { expect, test } from "nsh/test";
import { PROJECT_ICONS } from "../../../packages/shared/src/protocol/project-icons";
import { CONVERSATION_ACTIONS, SEARCH_ACTIONS } from "../src/lib/search-items";
import { BADGE_NAMES, badgeSvg } from "../src/ui/badge-glyphs";
import { GLYPHS } from "../src/ui/glyph-registry";
import { SYSTEM_ICON_SOURCES } from "../src/lib/system-icons";
import { ALL_SF_SYMBOLS, ICON_SPECS, LUCIDE_FALLBACK_KEYS, RAYCAST_ICON_KEYS } from "../src/ui/icon-registry";
import { HARDWARE_FALLBACK_KINDS, resolveIconRender } from "../src/ui/icons";

test("every icon is drawn on the unified 16x16 grid with @raycast/icons primary and optical Lucide fallbacks", () => {
  const LUCIDE_ON_16 = 'scale(0.6666666666666666)" fill="none" stroke="currentColor" stroke-width="2.25"';
  const oddLucide = LUCIDE_FALLBACK_KEYS.filter((name) => !(GLYPHS[name] ?? "").includes(LUCIDE_ON_16));
  expect(oddLucide).toEqual([]);

  const oddRaycast = RAYCAST_ICON_KEYS.filter((name) => {
    const body = GLYPHS[name] ?? "";
    return !body || body.includes("scale(0.6666666666666666)");
  });
  expect(oddRaycast).toEqual([]);

  expect(RAYCAST_ICON_KEYS.length).toBeGreaterThanOrEqual(130);
  expect(LUCIDE_FALLBACK_KEYS.length).toBeLessThanOrEqual(46);
  expect(RAYCAST_ICON_KEYS.length + LUCIDE_FALLBACK_KEYS.length).toBe(Object.keys(ICON_SPECS).length);
});

test("every icon takes the ink it is given", () => {
  const fixed = Object.entries(GLYPHS).filter(([, body]) => /(?:fill|stroke)="#/.test(body) || !body.includes("currentColor"));
  expect(fixed.map(([name]) => name)).toEqual([]);
});

test("every UI and project icon resolves cleanly from @raycast/icons or documented Lucide fallbacks", () => {
  const specKeys = Object.keys(ICON_SPECS).sort();
  const glyphKeys = Object.keys(GLYPHS).sort();
  expect(glyphKeys).toEqual(specKeys);

  const missingProject = PROJECT_ICONS.filter((name) => !ICON_SPECS[name] || !GLYPHS[name]);
  expect(missingProject).toEqual([]);

  const missingActions = [...CONVERSATION_ACTIONS, ...SEARCH_ACTIONS].filter((action) => !ICON_SPECS[action.icon] || !GLYPHS[action.icon]);
  expect(missingActions.map((action) => action.icon)).toEqual([]);

  for (const core of ["copy", "check", "folder", "settings", "search", "link", "refresh", "compose", "microphone-off", "share", "command", "arrow-down", "file-code"]) {
    expect(ICON_SPECS[core]?.source).toBe("raycast");
  }
});

test("resolveIconRender renders unified @raycast/icons SVGs across macOS, iOS, Windows, and Linux", () => {
  for (const os of ["macos", "ios", "linux", "windows"]) {
    const res = resolveIconRender("copy", { os, ink: "#1d1d1f" });
    expect(res.kind).toBe("raycast");
    expect(res.icon).toBe("CopyClipboard");
    expect(res.src.startsWith("data:image/svg+xml,")).toBe(true);
    expect(decodeURIComponent(res.src)).toContain("#1d1d1f");
  }

  const fallback = resolveIconRender("git-branch", { os: "macos", ink: "#f5f5f7" });
  expect(fallback.kind).toBe("lucide");
  expect(fallback.icon).toBe("git-branch");
  expect(fallback.src.startsWith("data:image/svg+xml,")).toBe(true);

  expect(ALL_SF_SYMBOLS.length).toBeLessThanOrEqual(8);

  const miniChevrons = Object.entries(ICON_SPECS)
    .filter(([, spec]) => /^Chevron.*Small$/.test(spec.icon))
    .map(([key]) => key)
    .sort();
  expect(miniChevrons).toEqual(["chevron-down", "chevron-left", "chevron-right", "chevron-up"]);
  expect(ICON_SPECS["chevron-down"]?.icon).toBe("ChevronDownSmall");
  expect(ICON_SPECS["chevron-right"]?.icon).toBe("ChevronRightSmall");
  expect(ICON_SPECS["chevron-up"]?.icon).toBe("ChevronUpSmall");
  expect(ICON_SPECS["chevron-left"]?.icon).toBe("ChevronLeftSmall");
  expect(ICON_SPECS.back?.icon).toBe("ChevronLeft");
  expect(ICON_SPECS.forward?.icon).toBe("ChevronRight");
});

test("hardware fallback SVGs cover Mac Studio and MacBook Air for cross-platform consistency", () => {
  expect(HARDWARE_FALLBACK_KINDS.has("mac-studio")).toBe(true);
  expect(HARDWARE_FALLBACK_KINDS.has("macbook-air")).toBe(true);
});

test("settings badges share one palette and one light", () => {
  const faces = new Set(BADGE_NAMES.map((name) => badgeSvg(name).match(/id="face".*?<\/linearGradient>/)?.[0]));
  expect(faces.size <= 7).toBe(true);
  expect(BADGE_NAMES.filter((name) => !badgeSvg(name).includes("feDropShadow"))).toEqual([]);
  for (const key of [
    "settings-general", "settings-folder", "settings-models", "settings-monitor",
    "settings-globe", "settings-layers", "settings-clock", "settings-usage",
    "settings-sliders", "settings-search", "settings-message", "settings-key",
    "settings-microphone", "settings-route", "settings-file-text",
  ] as const) {
    expect(Array.isArray(SYSTEM_ICON_SOURCES[key]) && SYSTEM_ICON_SOURCES[key].length > 0).toBe(true);
  }
  expect(badgeSvg("plug")).toContain("#12bd17");
  expect(badgeSvg("git-branch")).toContain("#6a28dc");
});
