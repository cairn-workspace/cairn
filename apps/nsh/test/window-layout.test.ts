import { describe, expect, test } from "nsh/test";
import {
  MAIN_WINDOW_MIN_SIZE,
  SETTINGS_WINDOW_MIN_SIZE,
  mainWindowPanelBounds,
  modelsSplitLayout,
  settingsLayoutMetrics,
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

  test("mainWindowPanelBounds preserves defaults when wide and prevents overflow when zoomed or narrow", () => {
    const wide = mainWindowPanelBounds(1280, { sidebarVisible: true, rightVisible: true });
    expect(wide.sidebarMin).toBe(232);
    expect(wide.centerMin).toBe(360);
    expect(wide.rightMin).toBe(280);

    for (const width of [800, 680, 613, 520]) {
      const b = mainWindowPanelBounds(width, { sidebarVisible: true, rightVisible: true });
      expect(b.sidebarMin + b.centerMin + b.rightMin + 4).toBeLessThanOrEqual(width);
      expect(b.sidebarMax).toBeGreaterThanOrEqual(b.sidebarMin);
      expect(b.rightMax).toBeGreaterThanOrEqual(b.rightMin);
    }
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
});
