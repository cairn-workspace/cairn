import { expect, test } from "nsh/test";
import { menuPoint } from "../src/ui/menu-button";

const button = { origin: { x: 10, y: 700 }, size: { width: 120, height: 32 } };
const items = [{ label: "a", onSelect: () => {} }, { type: "separator" as const }, null, { label: "b", onSelect: () => {} }];

test("a menu starts at the left edge of its button and just below it", () => {
  expect(menuPoint(button, items, { zoom: 1 })).toEqual({ x: 10, y: 736 });
});

test("above, the whole menu ends over the button", () => {
  expect(menuPoint(button, items, { zoom: 1, above: true })).toEqual({ x: 10, y: 625 });
  expect(menuPoint({ ...button, origin: { x: 10, y: 20 } }, items, { zoom: 1, above: true }).y).toBe(0);
});

test("it follows the button when the window is zoomed", () => {
  expect(menuPoint(button, items, { zoom: 1.5 })).toEqual({ x: 15, y: 1102 });
});
