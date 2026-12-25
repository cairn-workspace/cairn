import type { TextLayoutLine } from "nsh";

export interface StrokeBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

type Point = [number, number];
export interface StrokeShape {
  top: Point[];
  end: Point[];
  bottom: Point[];
  start: Point[];
}

export const STROKE_BLEED = 10;
const STROKE_HEIGHT = 21;

const lineEnd = (line: TextLayoutLine) => line.bounds.origin.x + line.bounds.size.width;

export function strokeBoxes(all: TextLayoutLine[], untilStart: TextLayoutLine[], untilEnd: TextLayoutLine[]): StrokeBox[] {
  const last = untilEnd.length - 1;
  if (last < 0 || last >= all.length) return [];
  let first = Math.max(0, untilStart.length - 1);
  let from = untilStart.length > 0 ? lineEnd(untilStart[first]!) : 0;
  if (first < last && lineEnd(all[first]!) - from < 4) {
    first += 1;
    from = all[first]!.bounds.origin.x;
  }
  const boxes: StrokeBox[] = [];
  for (let at = first; at <= last; at += 1) {
    const line = all[at]!;
    const x = at === first ? from : line.bounds.origin.x;
    const right = at === last ? lineEnd(untilEnd[last]!) : lineEnd(line);
    if (right - x < 2) continue;
    boxes.push({ x, y: line.bounds.origin.y + (line.bounds.size.height - STROKE_HEIGHT) / 2, width: right - x, height: STROKE_HEIGHT });
  }
  return boxes;
}

function chance(seed: number) {
  let state = seed;
  return () => {
    state = (state * 16807) % 2147483647;
    return state / 2147483647;
  };
}

export function strokeShape(width: number, height: number, seed: number): StrokeShape {
  const next = chance(seed + 7);
  const steps = Math.max(4, Math.round(width / 34));
  const slant = (next() - 0.5) * 2;
  const left = STROKE_BLEED;
  const right = left + width;
  const edge = (y: number, rough: number) =>
    Array.from({ length: steps + 1 }, (_, i): Point => [left + (width * i) / steps, y + slant * (i / steps) + (next() - 0.5) * rough]);
  return {
    top: edge(STROKE_BLEED, 1.5),
    end: [0.12, 0.3, 0.46, 0.64, 0.84].map((k, i): Point => [right + (i % 2 ? 1 : 4) + next() * 4, STROKE_BLEED + height * k]),
    bottom: edge(STROKE_BLEED + height, 1.7).reverse(),
    start: [0.8, 0.55, 0.25].map((k, i): Point => [left - (i % 2 ? 0 : 3) - next() * 2, STROKE_BLEED + height * k]),
  };
}
