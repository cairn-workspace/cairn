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

test("assertZeroLayoutShift rejects sibling height growth even when top y is unchanged", () => {
  const rects: Record<string, LayoutRect> = {
    "sibling-row": { x: 20, y: 148, width: 320, height: 40 },
  };
  const app = createFakeApp(rects);
  const before = captureLayoutSnapshot(app, { siblingTestIds: ["sibling-row"] });
  rects["sibling-row"] = { x: 20, y: 148, width: 320, height: 68 };
  const after = captureLayoutSnapshot(app, { siblingTestIds: ["sibling-row"] });
  expect(after.siblings["sibling-row"].y).toBe(before.siblings["sibling-row"].y);
  let errorMessage = "";
  try {
    assertZeroLayoutShift(before, after);
  } catch (err) {
    errorMessage = err instanceof Error ? err.message : String(err);
  }
  expect(errorMessage.includes('sibling "sibling-row" changed height by 28px')).toBe(true);
});

test("assertZeroLayoutShift rejects sibling horizontal drift even when y is unchanged", () => {
  const rects: Record<string, LayoutRect> = {
    "sibling-row": { x: 20, y: 148, width: 320, height: 40 },
  };
  const app = createFakeApp(rects);
  const before = captureLayoutSnapshot(app, { siblingTestIds: ["sibling-row"] });
  rects["sibling-row"] = { x: 44, y: 148, width: 320, height: 40 };
  const after = captureLayoutSnapshot(app, { siblingTestIds: ["sibling-row"] });
  expect(after.siblings["sibling-row"].y).toBe(before.siblings["sibling-row"].y);
  let errorMessage = "";
  try {
    assertZeroLayoutShift(before, after);
  } catch (err) {
    errorMessage = err instanceof Error ? err.message : String(err);
  }
  expect(errorMessage.includes('sibling "sibling-row" shifted horizontally by 24px')).toBe(true);
});

test("assertZeroLayoutShift rejects action button x drift even when width is unchanged", () => {
  const rects: Record<string, LayoutRect> = {
    "action-save": { x: 200, y: 100, width: 88, height: 32 },
  };
  const app = createFakeApp(rects);
  const before = captureLayoutSnapshot(app, { actionButtonTestIds: ["action-save"] });
  rects["action-save"] = { x: 164, y: 100, width: 88, height: 32 };
  const after = captureLayoutSnapshot(app, { actionButtonTestIds: ["action-save"] });
  expect(after.actions["action-save"].width).toBe(before.actions["action-save"].width);
  let errorMessage = "";
  try {
    assertZeroLayoutShift(before, after);
  } catch (err) {
    errorMessage = err instanceof Error ? err.message : String(err);
  }
  expect(errorMessage.includes('action button "action-save" shifted horizontally by 36px')).toBe(true);
});

test("assertZeroLayoutShift rejects action button y shift and height change", () => {
  const rects: Record<string, LayoutRect> = {
    "action-save": { x: 20, y: 100, width: 88, height: 32 },
  };
  const app = createFakeApp(rects);
  const beforeY = captureLayoutSnapshot(app, { actionButtonTestIds: ["action-save"] });
  rects["action-save"] = { x: 20, y: 116, width: 88, height: 32 };
  const afterY = captureLayoutSnapshot(app, { actionButtonTestIds: ["action-save"] });
  let yError = "";
  try {
    assertZeroLayoutShift(beforeY, afterY);
  } catch (err) {
    yError = err instanceof Error ? err.message : String(err);
  }
  expect(yError.includes('action button "action-save" shifted vertically by 16px')).toBe(true);

  rects["action-save"] = { x: 20, y: 100, width: 88, height: 38 };
  const afterH = captureLayoutSnapshot(app, { actionButtonTestIds: ["action-save"] });
  let hError = "";
  try {
    assertZeroLayoutShift(beforeY, afterH);
  } catch (err) {
    hError = err instanceof Error ? err.message : String(err);
  }
  expect(hError.includes('action button "action-save" changed height by 6px')).toBe(true);
});
