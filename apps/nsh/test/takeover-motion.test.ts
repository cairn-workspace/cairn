import { expect, test } from "nsh/test";
import { actLasts, flightLasts, POINTER_ACTS } from "../src/lib/cairn-pointer";
import { bezier } from "../src/lib/curves";
import { pointerHome, seatInk, TAKEOVER_MS, thumbAt } from "../src/lib/takeover-motion";
import { TAKEOVER_COLORS } from "../src/ui/surface-tokens";

test("the switch starts and ends exactly on a seat", () => {
  for (const at of [thumbAt, pointerHome]) {
    expect(at(0)).toBe(0);
    expect(at(TAKEOVER_MS)).toBe(1);
  }
  expect(bezier(0.42, 0, 0.58, 1)(0.5)).toBeGreaterThan(0.49);
  expect(bezier(0.42, 0, 0.58, 1)(0.5)).toBeLessThan(0.51);
});

test("both labels stay readable on what is under them at rest, in light and dark", () => {
  const light = (color: string) => {
    const [r, g, b] = color.match(/\d+/g)!.map((v) => {
      const c = Number(v) / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const contrast = (a: string, b: string) => {
    const [high, low] = [light(a), light(b)].sort((x, y) => y - x);
    return (high! + 0.05) / (low! + 0.05);
  };
  for (const palette of [TAKEOVER_COLORS.light, TAKEOVER_COLORS.dark]) {
    expect(contrast(seatInk(0, "cairn", palette), `rgb(${palette.ink.join()})`)).toBeGreaterThan(4.5);
    expect(contrast(seatInk(0, "owner", palette), `rgb(${palette.pill.join()})`)).toBeGreaterThan(4.5);
    expect(contrast(seatInk(TAKEOVER_MS, "owner", palette), `rgb(${palette.paper.join()})`)).toBeGreaterThan(4.5);
    expect(contrast(seatInk(TAKEOVER_MS, "cairn", palette), `rgb(${palette.ink.join()})`)).toBeGreaterThan(4.5);
  }
});

test("the pointer arrives while the act is still news, however far it flies", () => {
  expect(flightLasts(10)).toBeLessThan(110);
  expect(flightLasts(2_000)).toBeLessThan(300);
});

test("every action a computer reports has a drawing that ends", () => {
  for (const act of POINTER_ACTS.filter((name) => name !== "idle")) expect(actLasts(act)).toBeGreaterThan(0);
  expect(actLasts("idle")).toBe(0);
});
