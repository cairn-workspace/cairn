import { expect, test } from "nsh/test";
import { actLasts, flightLasts, POINTER_ACTS } from "../src/lib/cairn-pointer";
import { bezier } from "../src/lib/curves";
import { css, paintTakeover, pointerHome, seatInk, type Stage, type TakeoverCanvasContext, TAKEOVER_MS, thumbAt } from "../src/lib/takeover-motion";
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
    expect(contrast(seatInk(TAKEOVER_MS, "cairn", palette), `rgb(${palette.frame.join()})`)).toBeGreaterThan(4.0);
  }
  expect(TAKEOVER_COLORS.light.frame).toEqual([0, 122, 255]);
  expect(TAKEOVER_COLORS.dark.frame).toEqual([10, 132, 255]);
});

test("the pointer arrives while the act is still news, however far it flies", () => {
  expect(flightLasts(10)).toBeLessThan(110);
  expect(flightLasts(2_000)).toBeLessThan(300);
});

test("every action a computer reports has a drawing that ends", () => {
  for (const act of POINTER_ACTS.filter((name) => name !== "idle")) expect(actLasts(act)).toBeGreaterThan(0);
  expect(actLasts("idle")).toBe(0);
});

function createRecordingContext() {
  const fills: string[] = [];
  const strokes: string[] = [];
  const arcs: Array<{ x: number; y: number; r: number }> = [];
  let fillStyle: TakeoverCanvasContext["fillStyle"] = "";
  let strokeStyle: TakeoverCanvasContext["strokeStyle"] = "";
  const ctx: TakeoverCanvasContext = {
    get fillStyle() {
      return fillStyle;
    },
    set fillStyle(next) {
      fillStyle = next;
    },
    get strokeStyle() {
      return strokeStyle;
    },
    set strokeStyle(next) {
      strokeStyle = next;
    },
    lineWidth: 0,
    save() {},
    restore() {},
    clip() {},
    fill() {
      fills.push(String(fillStyle));
    },
    stroke() {
      strokes.push(String(strokeStyle));
    },
    setLineDash() {},
    beginPath() {},
    closePath() {},
    arc(x: number, y: number, r: number) {
      arcs.push({ x, y, r });
    },
  };
  return { ctx, fills, strokes, arcs };
}

test("single-capsule takeover paints a paper contrast backing at rest and stays clean while idle", () => {
  const stages: Stage[] = [
    { screen: { x: 80, y: 20, w: 640, h: 400 }, seat: { x: 334, y: 428, w: 132, h: 36 }, narrow: false },
    { screen: { x: 18, y: 20, w: 300, h: 188 }, seat: { x: 102, y: 216, w: 132, h: 36 }, narrow: true },
  ];

  for (const palette of [TAKEOVER_COLORS.light, TAKEOVER_COLORS.dark]) {
    const frameCss = css(palette.frame);
    for (const stage of stages) {
      const idle = createRecordingContext();
      paintTakeover(idle.ctx, stage, 0, palette, { singleCapsule: true });
      expect(idle.fills).toEqual([]);
      expect(idle.strokes).toEqual([]);

      const taken = createRecordingContext();
      paintTakeover(taken.ctx, stage, TAKEOVER_MS, palette, { singleCapsule: true });
      expect(taken.fills).toContain(frameCss);
      expect(taken.strokes).toContain(frameCss);
      expect(taken.fills).toContain(css(palette.paper));
      const expectedRadius = stage.seat.h / 2 - 0.5;
      const expectedCenterY = stage.seat.y + stage.seat.h / 2;
      expect(taken.arcs.filter((a) => Math.abs(a.r - expectedRadius) < 0.01 && Math.abs(a.y - expectedCenterY) < 0.01).length).toBe(2);
    }

    const dualIdle = createRecordingContext();
    paintTakeover(dualIdle.ctx, stages[0]!, 0, palette);
    expect(dualIdle.fills).toContain(css(palette.pill));
    expect(dualIdle.arcs.length).toBe(2);

    const dualTaken = createRecordingContext();
    paintTakeover(dualTaken.ctx, stages[0]!, TAKEOVER_MS, palette);
    expect(dualTaken.fills).toContain(frameCss);
    expect(dualTaken.strokes).toContain(frameCss);
  }
});
