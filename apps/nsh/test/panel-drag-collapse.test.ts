import { expect, test } from "nsh/test";
import {
  dragCollapseFloor,
  dragCollapseThreshold,
  evaluatePanelDragCollapse,
  panelResizing,
  settlePanelDragWidth,
} from "../src/lib/panel-drag-collapse";
import { strokeKey } from "../src/ui/marker-text";

test("damped drag-to-collapse resists below minSize and collapses past threshold while preserving restore width", () => {
  const minSize = 232;
  const maxSize = 380;
  const floor = dragCollapseFloor(minSize);
  const threshold = dragCollapseThreshold(minSize);
  expect(floor).toBeLessThan(threshold);
  expect(threshold).toBeLessThan(minSize);

  const normal = evaluatePanelDragCollapse({
    size: 290,
    minSize,
    maxSize,
    lastValidWidth: 260,
    side: "left",
  });
  expect(normal).toEqual({
    collapsed: false,
    panelSize: 290,
    restoreWidth: 290,
    dampedShift: 0,
    opacity: 1,
  });

  const damped = evaluatePanelDragCollapse({
    size: threshold + 20,
    minSize,
    maxSize,
    lastValidWidth: 290,
    side: "left",
  });
  expect(damped.collapsed).toBe(false);
  expect(damped.restoreWidth).toBe(290);
  expect(damped.dampedShift).toBeLessThan(0);
  expect(damped.opacity).toBeLessThan(1);
  expect(damped.opacity).toBeGreaterThan(0.5);

  const snappedBack = settlePanelDragWidth(damped.panelSize, minSize, maxSize, damped.restoreWidth);
  expect(snappedBack).toBe(290);

  const collapsed = evaluatePanelDragCollapse({
    size: threshold,
    minSize,
    maxSize,
    lastValidWidth: 290,
    side: "left",
  });
  expect(collapsed.collapsed).toBe(true);
  expect(collapsed.restoreWidth).toBe(290);
});

test("right panel damped drag-to-collapse shifts positively toward right edge and preserves restore width", () => {
  const minSize = 280;
  const maxSize = 680;
  const threshold = dragCollapseThreshold(minSize);

  const damped = evaluatePanelDragCollapse({
    size: threshold + 25,
    minSize,
    maxSize,
    lastValidWidth: 420,
    side: "right",
  });
  expect(damped.collapsed).toBe(false);
  expect(damped.restoreWidth).toBe(420);
  expect(damped.dampedShift).toBeGreaterThan(0);
  expect(damped.opacity).toBeLessThan(1);

  const collapsed = evaluatePanelDragCollapse({
    size: threshold - 5,
    minSize,
    maxSize,
    lastValidWidth: 420,
    side: "right",
  });
  expect(collapsed.collapsed).toBe(true);
  expect(collapsed.restoreWidth).toBe(420);
});

test("MarkerText strokeKey stays stable across width/x reflows and panelResizing defaults false", () => {
  expect(strokeKey(0, "dark")).toBe(strokeKey(0, "dark"));
  expect(strokeKey(0, "dark")).not.toBe(strokeKey(1, "dark"));
  expect(strokeKey(0, "dark")).not.toBe(strokeKey(0, "light"));
  expect(panelResizing()).toBe(false);
});
