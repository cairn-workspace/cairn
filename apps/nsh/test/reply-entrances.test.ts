import { expect, test } from "nsh/test";
import { drawingEntrances } from "../src/lib/reply-ui/entrances";

test("each stroke of a picture fades in on its own, from when it first appears", () => {
  const entrances = drawingEntrances(300);
  expect(entrances.started()).toBe(false);
  expect(entrances.shown("/0-rect", 1000)).toBe(0);
  expect(entrances.shown("/0-rect", 1150)).toBe(0.75);
  expect(entrances.shown("/1-text", 1300)).toBe(0);
  expect(entrances.shown("/0-rect", 1300)).toBe(1);
  expect(entrances.moving(1599)).toBe(true);
  expect(entrances.moving(1600)).toBe(false);
});

test("without motion a stroke is there at once", () => {
  const entrances = drawingEntrances(0);
  expect(entrances.shown("/0-rect", 1000)).toBe(1);
  expect(entrances.moving(1000)).toBe(false);
});
