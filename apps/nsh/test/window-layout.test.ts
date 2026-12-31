import { describe, expect, test } from "nsh/test";
import {
  MAIN_WINDOW_MIN_SIZE,
  SETTINGS_CONTENT_MAX_WIDTH,
  SETTINGS_WINDOW_MIN_SIZE,
  mainWindowPanelBounds,
  modelsSplitCardHeight,
  modelsSplitLayout,
  outputsGridColumns,
  settingsLayoutMetrics,
  effectiveZoomedSize,
  estimateModelsSplitWidth,
  seedSettingsWidth,
  settingsTopBarRightInset,
  zoomSurfaceStyle,
} from "../src/lib/window-layout";

describe("window responsive layout and zoom scaling", () => {
  test("zoomSurfaceStyle returns undefined at 1x and inverse-sized scaled surface otherwise", () => {
    expect(zoomSurfaceStyle(1)).toBeUndefined();
    expect(zoomSurfaceStyle(0)).toBeUndefined();
    expect(zoomSurfaceStyle(1.25)).toEqual({
      position: "absolute",
      top: 0,
      left: 0,
      width: "80%",
      height: "80%",
      transform: "scale(1.25)",
      transformOrigin: "top left",
    });
  });

  test("main window and settings minSize fit Windows DPI and half-screen snap", () => {
    expect(MAIN_WINDOW_MIN_SIZE.width).toBeLessThanOrEqual(680);
    expect(MAIN_WINDOW_MIN_SIZE.height).toBeLessThanOrEqual(520);
    expect(SETTINGS_WINDOW_MIN_SIZE.width).toBeLessThanOrEqual(560);
    expect(SETTINGS_WINDOW_MIN_SIZE.height).toBeLessThanOrEqual(440);
  });

  test("mainWindowPanelBounds lets the right panel resize freely on wide screens and prevents overflow when narrow", () => {
    const wide = mainWindowPanelBounds(1280, { sidebarVisible: true, rightVisible: true });
    expect(wide.sidebarMin).toBe(220);
    expect(wide.sidebarMax).toBe(420);
    expect(wide.centerMin).toBe(320);
    expect(wide.rightMin).toBe(280);
    expect(wide.rightMax).toBe(1280 - 4 - 220 - 320);

    const ultraWide = mainWindowPanelBounds(1920, { sidebarVisible: false, rightVisible: true });
    expect(ultraWide.rightMax).toBe(1920 - 4 - 320);

    for (const width of [800, 680, 613, 520]) {
      const b = mainWindowPanelBounds(width, { sidebarVisible: true, rightVisible: true });
      expect(b.sidebarMin + b.centerMin + b.rightMin + 4).toBeLessThanOrEqual(width);
      expect(b.sidebarMax).toBeGreaterThanOrEqual(b.sidebarMin);
      expect(b.rightMax).toBeGreaterThanOrEqual(b.rightMin);
    }
  });

  test("outputsGridColumns switches to one column below 280px", () => {
    expect(outputsGridColumns(0)).toBe(1);
    expect(outputsGridColumns(196)).toBe(1);
    expect(outputsGridColumns(279)).toBe(1);
    expect(outputsGridColumns(280)).toBe(2);
    expect(outputsGridColumns(320)).toBe(2);
    expect(outputsGridColumns(600)).toBe(3);
    expect(outputsGridColumns(900)).toBe(4);
  });

  test("settingsLayoutMetrics scales sidebar, padding, and max-width smoothly across viewports", () => {
    expect(SETTINGS_CONTENT_MAX_WIDTH).toBe(1600);

    const standard = settingsLayoutMetrics(960);
    expect(standard.sidebarWidth).toBe(212);
    expect(standard.compact).toBe(false);
    expect(standard.contentPaddingClass).toContain("max-w-[1600px]");

    const wide = settingsLayoutMetrics(1440);
    expect(wide.sidebarWidth).toBe(228);
    expect(wide.compact).toBe(false);
    expect(wide.contentPaddingClass).toContain("px-8");

    const medium = settingsLayoutMetrics(700);
    expect(medium.sidebarWidth).toBeGreaterThanOrEqual(168);
    expect(medium.compact).toBe(false);

    const zoomed = settingsLayoutMetrics(480);
    expect(zoomed.sidebarWidth).toBeLessThan(180);
    expect(zoomed.sidebarWidth).toBeGreaterThanOrEqual(148);
    expect(zoomed.compact).toBe(true);
    expect(zoomed.toastRoom).toBeLessThanOrEqual(480 - zoomed.sidebarWidth);
  });

  test("modelsSplitLayout scales provider column and quota bars on wide windows and stacks when narrow", () => {
    expect(modelsSplitLayout(640, false)).toEqual({ stacked: false, providerListWidth: 188, quotaBarWidth: 72 });
    const wide = modelsSplitLayout(960, false);
    expect(wide).toEqual({ stacked: false, providerListWidth: 230, quotaBarWidth: 108 });
    const ultraWide = modelsSplitLayout(1280, false);
    expect(ultraWide).toEqual({ stacked: false, providerListWidth: 248, quotaBarWidth: 132 });
    const medium = modelsSplitLayout(500, false);
    expect(medium.stacked).toBe(false);
    expect(medium.providerListWidth).toBeLessThan(188);
    expect(medium.providerListWidth).toBeGreaterThanOrEqual(148);
    expect(medium.quotaBarWidth).toBe(72);
    expect(modelsSplitLayout(420, false).stacked).toBe(true);
    expect(modelsSplitLayout(800, true).stacked).toBe(true);
  });

  test("modelsSplitCardHeight fills right down to the bottom margin across min, default, and max heights", () => {
    expect(modelsSplitCardHeight(720, { stacked: true })).toBeUndefined();
    expect(modelsSplitCardHeight(0)).toBe(460);
    expect(modelsSplitCardHeight(400)).toBe(320);
    expect(modelsSplitCardHeight(720)).toBe(512);
    expect(modelsSplitCardHeight(960)).toBe(752);
    expect(modelsSplitCardHeight(960, { hasProjectOverrides: true })).toBe(636);
    expect(modelsSplitCardHeight(720, { measuredTopOffset: 174 })).toBe(530);
    expect(modelsSplitCardHeight(900, { measuredTopOffset: 174 })).toBe(710);
  });

  test("frame-0 seeding avoids wide defaults on narrow or zoomed viewports", () => {
    expect(effectiveZoomedSize({ width: 720, height: 520 }, 1.2)).toEqual({ width: 600, height: 433 });
    expect(effectiveZoomedSize({ width: 1280, height: 820 }, 1)).toEqual({ width: 1280, height: 820 });

    const narrowSettingsWidth = seedSettingsWidth(720, 1.2);
    expect(narrowSettingsWidth).toBe(600);
    expect(settingsLayoutMetrics(narrowSettingsWidth).sidebarWidth).toBeLessThan(212);
    expect(modelsSplitLayout(estimateModelsSplitWidth(narrowSettingsWidth), false).stacked).toBe(true);

    const zoomedWideSettingsWidth = seedSettingsWidth(1280, 1.5);
    expect(zoomedWideSettingsWidth).toBe(640);
    expect(settingsLayoutMetrics(zoomedWideSettingsWidth).sidebarWidth).toBeLessThan(212);
    expect(modelsSplitLayout(estimateModelsSplitWidth(zoomedWideSettingsWidth), false).stacked).toBe(true);

    const standardSettingsWidth = seedSettingsWidth(1280, 1);
    expect(standardSettingsWidth).toBe(960);
    expect(settingsLayoutMetrics(standardSettingsWidth).sidebarWidth).toBe(212);
    expect(modelsSplitLayout(estimateModelsSplitWidth(standardSettingsWidth), false).stacked).toBe(false);

    expect(estimateModelsSplitWidth(2000)).toBe(1600 - 64);
  });

  test("settingsTopBarRightInset tracks compact, medium, standard, wide, and centered ultrawide topbars", () => {
    expect(settingsTopBarRightInset(520)).toBe(14);
    expect(settingsTopBarRightInset(700)).toBe(20);
    expect(settingsTopBarRightInset(960)).toBe(24);
    expect(settingsTopBarRightInset(1440)).toBe(32);
    expect(settingsTopBarRightInset(2028)).toBe(132);
  });
});
