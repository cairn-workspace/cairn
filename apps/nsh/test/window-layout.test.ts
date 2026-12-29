import { describe, expect, test } from "nsh/test";
import {
  MAIN_WINDOW_MIN_SIZE,
  SETTINGS_WINDOW_MIN_SIZE,
  mainWindowPanelBounds,
  modelsSplitLayout,
  outputsGridColumns,
  settingsLayoutMetrics,
  showSidebarSearchButton,
  effectiveZoomedSize,
  estimateModelsSplitWidth,
  seedSettingsWidth,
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

  test("mainWindowPanelBounds uses relaxed bounds when wide and prevents overflow when zoomed or narrow", () => {
    const wide = mainWindowPanelBounds(1280, { sidebarVisible: true, rightVisible: true });
    expect(wide.sidebarMin).toBe(180);
    expect(wide.sidebarMax).toBe(420);
    expect(wide.centerMin).toBe(320);
    expect(wide.rightMin).toBe(220);
    expect(wide.rightMax).toBe(760);

    for (const width of [800, 680, 613, 520]) {
      const b = mainWindowPanelBounds(width, { sidebarVisible: true, rightVisible: true });
      expect(b.sidebarMin + b.centerMin + b.rightMin + 4).toBeLessThanOrEqual(width);
      expect(b.sidebarMax).toBeGreaterThanOrEqual(b.sidebarMin);
      expect(b.rightMax).toBeGreaterThanOrEqual(b.rightMin);
    }
  });

  test("showSidebarSearchButton hides the search button below 210px or when closed", () => {
    expect(showSidebarSearchButton(true, 264)).toBe(true);
    expect(showSidebarSearchButton(true, 210)).toBe(true);
    expect(showSidebarSearchButton(true, 209)).toBe(false);
    expect(showSidebarSearchButton(true, 180)).toBe(false);
    expect(showSidebarSearchButton(false, 264)).toBe(false);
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

  test("settingsLayoutMetrics shrinks sidebar and padding smoothly on narrow or zoomed viewports", () => {
    const wide = settingsLayoutMetrics(960);
    expect(wide.sidebarWidth).toBe(212);
    expect(wide.compact).toBe(false);

    const zoomed = settingsLayoutMetrics(480);
    expect(zoomed.sidebarWidth).toBeLessThan(180);
    expect(zoomed.sidebarWidth).toBeGreaterThanOrEqual(148);
    expect(zoomed.compact).toBe(true);
    expect(zoomed.toastRoom).toBeLessThanOrEqual(480 - zoomed.sidebarWidth);
  });

  test("modelsSplitLayout stacks when narrow or on phone and narrows list column on medium widths", () => {
    expect(modelsSplitLayout(640, false)).toEqual({ stacked: false, providerListWidth: 188 });
    const medium = modelsSplitLayout(500, false);
    expect(medium.stacked).toBe(false);
    expect(medium.providerListWidth).toBeLessThan(188);
    expect(medium.providerListWidth).toBeGreaterThanOrEqual(148);
    expect(modelsSplitLayout(420, false).stacked).toBe(true);
    expect(modelsSplitLayout(800, true).stacked).toBe(true);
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
  });
});
