import { expect, test } from "nsh/test";
import type { CanvasRenderingContext2D } from "nsh";
import { drawSign, type SignState } from "../src/ui/state-sign";

const OUTCOMES: readonly SignState[] = ["check-circle", "x-circle", "minus-circle", "help", "git-merge"];

function ringOf(state: SignState, tone: "waiting" | "muted") {
  const seen: { radius: number; width: number; strength: number }[] = [];
  const glyphs: { width: number; strength: number }[] = [];
  const pen = {
    lineWidth: 0,
    globalAlpha: 1,
    lastRadius: 0,
    save() {},
    restore() {},
    scale() {},
    translate() {},
    beginPath() {},
    arc(_x: number, _y: number, radius: number) {
      pen.lastRadius = radius;
    },
    stroke(path?: unknown) {
      if (path) glyphs.push({ width: pen.lineWidth, strength: pen.globalAlpha });
      else seen.push({ radius: pen.lastRadius, width: pen.lineWidth, strength: pen.globalAlpha });
    },
  };
  drawSign(pen as Partial<CanvasRenderingContext2D> as CanvasRenderingContext2D, { width: 16, height: 16 }, state, tone, 1);
  return { seen, glyphs };
}

for (const tone of ["waiting", "muted"] as const) {
  test(`every ${tone} sign has the same ring, stroke and strength`, () => {
    const first = ringOf("check-circle", tone);
    expect(first.seen.length).toBe(1);
    expect(first.glyphs.length).toBe(1);
    for (const state of OUTCOMES) expect(ringOf(state, tone)).toEqual(first);
  });
}

test("a sign that waits for the user is drawn at full strength", () => {
  for (const state of OUTCOMES) expect(ringOf(state, "waiting").seen[0]?.strength).toBe(1);
});
