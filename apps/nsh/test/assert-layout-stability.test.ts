import { expect, test } from "nsh/test";
import {
  assertStableAcrossTransition,
  assertZeroLayoutShift,
  captureLayoutSnapshot,
  type LayoutQueryable,
  type LayoutRect,
} from "./assert-layout-stability";

function createFakeApp(rects: Record<string, LayoutRect>): LayoutQueryable {
  return {
    layout(selector: string) {
      return rects[selector] ?? null;
    },
  };
}

test("assertZeroLayoutShift passes when sibling y and action width stay within 1px", async () => {
  const rects: Record<string, LayoutRect> = {
    "action-save": { x: 20, y: 100, width: 88, height: 32 },
    "sibling-row": { x: 20, y: 148, width: 320, height: 40 },
  };
  const app = createFakeApp(rects);
  await assertStableAcrossTransition(
    app,
    { siblingTestIds: ["sibling-row"], actionButtonTestIds: ["action-save"] },
    () => {
      rects["action-save"] = { x: 20, y: 100, width: 89, height: 32 };
      rects["sibling-row"] = { x: 20, y: 149, width: 320, height: 40 };
    },
  );
  expect(true).toBe(true);
});

test("assertZeroLayoutShift fails when action button widens during pending state", () => {
  const rects: Record<string, LayoutRect> = {
    "action-save": { x: 20, y: 100, width: 88, height: 32 },
    "sibling-row": { x: 20, y: 148, width: 320, height: 40 },
  };
  const app = createFakeApp(rects);
  const before = captureLayoutSnapshot(app, {
    siblingTestIds: ["sibling-row"],
    actionButtonTestIds: ["action-save"],
  });
  rects["action-save"] = { x: 20, y: 100, width: 112, height: 32 };
  const after = captureLayoutSnapshot(app, {
    siblingTestIds: ["sibling-row"],
    actionButtonTestIds: ["action-save"],
  });
  let errorMessage = "";
  try {
    assertZeroLayoutShift(before, after);
  } catch (err) {
    errorMessage = err instanceof Error ? err.message : String(err);
  }
  expect(errorMessage.includes('action button "action-save" changed width by 24px')).toBe(true);
});

test("assertZeroLayoutShift fails when sibling shifts vertically on error banner", () => {
  const rects: Record<string, LayoutRect> = {
    "action-save": { x: 20, y: 100, width: 88, height: 32 },
    "sibling-row": { x: 20, y: 148, width: 320, height: 40 },
  };
  const app = createFakeApp(rects);
  const before = captureLayoutSnapshot(app, {
    siblingTestIds: ["sibling-row"],
    actionButtonTestIds: ["action-save"],
  });
  rects["sibling-row"] = { x: 20, y: 192, width: 320, height: 40 };
  const after = captureLayoutSnapshot(app, {
    siblingTestIds: ["sibling-row"],
    actionButtonTestIds: ["action-save"],
  });
  let errorMessage = "";
  try {
    assertZeroLayoutShift(before, after);
  } catch (err) {
    errorMessage = err instanceof Error ? err.message : String(err);
  }
  expect(errorMessage.includes('sibling "sibling-row" shifted vertically by 44px')).toBe(true);
});

test("captureLayoutSnapshot fails when a tracked testID is missing", () => {
  const app = createFakeApp({});
  let errorMessage = "";
  try {
    captureLayoutSnapshot(app, { siblingTestIds: ["missing-row"] });
  } catch (err) {
    errorMessage = err instanceof Error ? err.message : String(err);
  }
  expect(errorMessage.includes('missing sibling "missing-row"')).toBe(true);
});
