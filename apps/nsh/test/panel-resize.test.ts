import { readFile } from "fs/promises";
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

test("RightTabTrack lives inside RightPanel instead of RightToolbar and rightPanelTargetGeometry is retired", async () => {
  expect("rightPanelTargetGeometry" in windowLayout).toBe(false);
  const source = await readFile("src/components/RightPanel.tsx", "utf8");
  const toolbarStart = source.indexOf("export function RightToolbar(");
  const trackStart = source.indexOf("function RightTabTrack(");
  const panelStart = source.indexOf("export function RightPanel(");
  expect(toolbarStart).toBeGreaterThan(-1);
  expect(trackStart).toBeGreaterThan(toolbarStart);
  expect(panelStart).toBeGreaterThan(trackStart);

  const toolbarBlock = source.slice(toolbarStart, trackStart);
  const panelBlock = source.slice(panelStart);
  expect(toolbarBlock.includes("right-tab-track")).toBe(false);
  expect(toolbarBlock.includes("RightTabTrack")).toBe(false);
  expect(panelBlock.includes("<RightTabTrack")).toBe(true);
});
