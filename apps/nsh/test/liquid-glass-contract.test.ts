import { expect, test } from "nsh/test";
import {
  glassOverPage,
  mediaOverlayGlassStyle,
  phoneSheetPopupStyle,
  popoverGlassStyle,
  resolveGlassMaterial,
  SURFACE_PRESETS,
  surfaceShellClass,
  VIEWER_CONTROL,
  type SurfacePreset,
} from "../src/ui/surface-tokens";

function parseAlpha(color: unknown): number | null {
  if (typeof color !== "string") return null;
  const trimmed = color.trim().toLowerCase();
  if (trimmed === "transparent") return 0;
  const rgbaMatch = trimmed.match(/^rgba\(\s*[\d.]+\s*,\s*[\d.]+\s*,\s*[\d.]+\s*,\s*([\d.]+)\s*\)$/);
  if (rgbaMatch) return Number.parseFloat(rgbaMatch[1]!);
  if (/^rgb\(\s*[\d.]+\s*,\s*[\d.]+\s*,\s*[\d.]+\s*\)$/.test(trimmed)) return 1;
  if (/^#[0-9a-f]{6}$/.test(trimmed)) return 1;
  if (/^#[0-9a-f]{8}$/.test(trimmed)) return Number.parseInt(trimmed.slice(7, 9), 16) / 255;
  return null;
}

const BARE_GLASS_PRESETS: SurfacePreset[] = [
  "popover",
  "palette",
  "notice",
  "pill",
  "tooltip",
  "menu",
  "bar",
  "composer",
  "question",
  "sheet",
  "capsule",
];

test("resolveGlassMaterial gates Liquid Glass, blur, and opaque fallbacks by OS and version", () => {
  expect(resolveGlassMaterial("macos", "26.0")).toBe("liquid");
  expect(resolveGlassMaterial("macos", "27.2.1")).toBe("liquid");
  expect(resolveGlassMaterial("macos", "")).toBe("liquid");
  expect(resolveGlassMaterial("macos", "0.0")).toBe("liquid");
  expect(resolveGlassMaterial("ios", "26.1")).toBe("liquid");
  expect(resolveGlassMaterial("ios", "")).toBe("liquid");
  expect(resolveGlassMaterial("ios", "0.0")).toBe("liquid");
  expect(resolveGlassMaterial("macos", "15.4")).toBe("blur");
  expect(resolveGlassMaterial("macos", "14.6")).toBe("blur");
  expect(resolveGlassMaterial("ios", "18.2")).toBe("blur");
  expect(resolveGlassMaterial("android", "33")).toBe("liquid");
  expect(resolveGlassMaterial("android", "31")).toBe("blur");
  expect(resolveGlassMaterial("android", "30")).toBe("opaque");
  expect(resolveGlassMaterial("windows", "11")).toBe("blur");
  expect(resolveGlassMaterial("linux", "6.8")).toBe("opaque");
});

test("liquid floating surfaces stay bare or lightly tinted so native specular rim and translucency remain intact", () => {
  for (const preset of BARE_GLASS_PRESETS) {
    expect(SURFACE_PRESETS[preset].backgroundColor).toBeUndefined();
    expect(SURFACE_PRESETS[preset].glassTintColor).toBeUndefined();
  }
  expect(surfaceShellClass("question")).toBe("border-[0.5px] border-foreground/[0.14]");

  for (const dark of [false, true]) {
    const popover = popoverGlassStyle(dark, "liquid");
    expect(popover.backgroundColor).toBe("transparent");
    expect(popover.borderWidth).toBe(0);
    expect(popover.glassTintColor).toBeUndefined();

    const media = mediaOverlayGlassStyle(dark, "liquid");
    expect(media.backgroundColor).toBe("transparent");
    expect(media.borderWidth).toBe(0);
    const mediaAlpha = parseAlpha(media.glassTintColor);
    expect(mediaAlpha).not.toBeNull();
    expect(mediaAlpha!).toBeGreaterThan(0);
    expect(mediaAlpha!).toBeLessThanOrEqual(0.3);
  }
});

test("blur and opaque fallbacks enforce readable alpha limits (exempting Windows blur fill at 0.96)", () => {
  for (const dark of [false, true]) {
    const blur = popoverGlassStyle(dark, "blur", "macos");
    expect(blur.backdropFilter).toBeTruthy();
    expect(parseAlpha(blur.backgroundColor)!).toBeLessThanOrEqual(0.8);

    const winBlur = popoverGlassStyle(dark, "blur", "windows");
    expect(winBlur.backdropFilter).toBeTruthy();
    expect(parseAlpha(winBlur.backgroundColor)).toBeCloseTo(0.96, 2);

    const mediaBlur = mediaOverlayGlassStyle(dark, "blur", "macos");
    expect(mediaBlur.backdropFilter).toBeTruthy();
    expect(parseAlpha(mediaBlur.backgroundColor)!).toBeLessThanOrEqual(0.8);

    const mediaWinBlur = mediaOverlayGlassStyle(dark, "blur", "windows");
    expect(parseAlpha(mediaWinBlur.backgroundColor)).toBeCloseTo(0.96, 2);

    const opaque = popoverGlassStyle(dark, "opaque", "linux");
    expect(opaque.glassEffect).toBeUndefined();
    expect(parseAlpha(opaque.backgroundColor)).toBe(1);

    const mediaOpaque = mediaOverlayGlassStyle(dark, "opaque", "linux");
    expect(mediaOpaque.glassEffect).toBeUndefined();
    expect(parseAlpha(mediaOpaque.backgroundColor)).toBe(1);
  }
});

test("surfaces under text use regular interactive bare glass while media viewer controls keep clear glass", () => {
  const overPage = glassOverPage("liquid");
  expect(overPage.glassEffect).toBe("regular interactive");
  expect(overPage.backgroundColor).toBe("transparent");
  expect(overPage.borderWidth).toBe(0);
  expect(overPage.glassTintColor).toBeUndefined();

  expect(SURFACE_PRESETS.thumb.glassEffect).toBe("regular interactive");
  expect(VIEWER_CONTROL.style.glassEffect).toBe("clear interactive");
});

test("iOS half-height sheets stay translucent on liquid glass while full-height and fallback sheets stay opaque", () => {
  const lightHalf = phoneSheetPopupStyle({ fullHeight: false, dark: false, hasCustomSurface: false, material: "liquid" });
  const darkHalf = phoneSheetPopupStyle({ fullHeight: false, dark: true, hasCustomSurface: false, material: "liquid" });
  expect(parseAlpha(lightHalf.backgroundColor)!).toBeGreaterThanOrEqual(0.45);
  expect(parseAlpha(lightHalf.backgroundColor)!).toBeLessThanOrEqual(0.65);
  expect(parseAlpha(darkHalf.backgroundColor)!).toBeGreaterThanOrEqual(0.45);
  expect(parseAlpha(darkHalf.backgroundColor)!).toBeLessThanOrEqual(0.65);

  const lightFull = phoneSheetPopupStyle({ fullHeight: true, dark: false, hasCustomSurface: false, material: "liquid" });
  const darkFull = phoneSheetPopupStyle({ fullHeight: true, dark: true, hasCustomSurface: false, material: "liquid" });
  expect(parseAlpha(lightFull.backgroundColor)).toBe(1);
  expect(parseAlpha(darkFull.backgroundColor)).toBe(1);

  const fallbackHalf = phoneSheetPopupStyle({ fullHeight: false, dark: true, hasCustomSurface: false, material: "blur" });
  expect(parseAlpha(fallbackHalf.backgroundColor)).toBe(1);

  const custom = phoneSheetPopupStyle({ fullHeight: false, dark: false, hasCustomSurface: true, material: "liquid" });
  expect(custom.backgroundColor).toBeUndefined();
});
