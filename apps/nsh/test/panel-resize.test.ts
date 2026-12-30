import { expect, test } from "nsh/test";
import { panelResizing } from "../src/lib/panel-resize";
import * as windowLayout from "../src/lib/window-layout";
import { strokeKey } from "../src/ui/marker-text";

test("MarkerText strokeKey stays stable across width/x reflows and panelResizing defaults false", () => {
  expect(strokeKey(0, "dark")).toBe(strokeKey(0, "dark"));
  expect(strokeKey(0, "dark")).not.toBe(strokeKey(1, "dark"));
  expect(strokeKey(0, "dark")).not.toBe(strokeKey(0, "light"));
  expect(panelResizing()).toBe(false);
});

test("rightPanelTargetGeometry is retired in favor of embedded RightTabTrack layout", () => {
  expect("rightPanelTargetGeometry" in windowLayout).toBe(false);
});

test("showSidebarSearchButton is retired now that sidebar min width is 220px", () => {
  expect("showSidebarSearchButton" in windowLayout).toBe(false);
});
