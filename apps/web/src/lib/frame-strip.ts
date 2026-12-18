export interface StrokeLayer {
  path: number;
  dasharray: number | readonly [number, number];
  dashoffset: number;
  opacity: number;
}

export interface StrokeStrip {
  paths: readonly string[];
  strokeWidth: number;
  pathLength: number;
  transform?: string;
  frames: readonly (readonly StrokeLayer[])[];
}

type Stop = readonly [percent: number, ...values: number[]];

export function interpolateStops(
  stops: readonly Stop[],
  percent: number,
  ease: (t: number) => number = (t) => t,
): number[] {
  const last = stops[stops.length - 1];
  if (last === undefined) return [];
  for (let i = 1; i < stops.length; i += 1) {
    const to = stops[i];
    const from = stops[i - 1];
    if (to === undefined || from === undefined || percent > to[0]) continue;
    const span = to[0] - from[0];
    const t = span === 0 ? 1 : ease((percent - from[0]) / span);
    return from.slice(1).map((value, j) => value + ((to[j + 1] ?? value) - value) * t);
  }
  return last.slice(1);
}

export function cubicBezier(x1: number, y1: number, x2: number, y2: number) {
  const cx = 3 * x1;
  const bx = 3 * (x2 - x1) - cx;
  const ax = 1 - cx - bx;
  const cy = 3 * y1;
  const by = 3 * (y2 - y1) - cy;
  const ay = 1 - cy - by;
  return (t: number): number => {
    let x = t;
    for (let i = 0; i < 8; i += 1) {
      const dx = ((ax * x + bx) * x + cx) * x - t;
      const slope = (3 * ax * x + 2 * bx) * x + cx;
      if (Math.abs(slope) < 1e-6) break;
      x = Math.min(1, Math.max(0, x - dx / slope));
    }
    return ((ay * x + by) * x + cy) * x;
  };
}

export const FRAME_STRIP_ROWS = 3;

export function frameCountFor(durationMs: number): number {
  return FRAME_STRIP_ROWS * Math.round((durationMs * 60) / 1000 / FRAME_STRIP_ROWS);
}

const round = (value: number) => Number(value.toFixed(4));
const KEYFRAME_EPSILON_PERCENT = 0.0005;
const WINDOW_PERCENT = 100 / FRAME_STRIP_ROWS;

export function frameStripAnimationName(columns: number): string {
  return `frame-strip-${columns}`;
}

export function frameStripKeyframes(columns: number): string {
  const stops = Array.from({ length: columns }, (_, k) => {
    const from = (k / columns) * WINDOW_PERCENT;
    const to = ((k + 1) / columns) * WINDOW_PERCENT - KEYFRAME_EPSILON_PERCENT;
    return `${round(from)}%,${round(to)}%{transform:translateX(${round((-k / columns) * 100)}%)}`;
  });
  return `@keyframes ${frameStripAnimationName(columns)}{${stops.join('')}${round(WINDOW_PERCENT)}%,100%{transform:translateX(-100%)}}`;
}

export function frameMidpoints(count: number): number[] {
  return Array.from({ length: count }, (_, k) => ((k + 0.5) / count) * 100);
}

export interface StripStroke {
  key: string;
  d: string;
  transform: string;
  dasharray: string;
  dashoffset: number;
  opacity: number;
}

export function stripRows(strip: StrokeStrip): StripStroke[][] {
  const columns = strip.frames.length / FRAME_STRIP_ROWS;
  const rows: StripStroke[][] = Array.from({ length: FRAME_STRIP_ROWS }, () => []);
  strip.frames.forEach((layers, k) => {
    const shift = `translate(${100 * (k % columns)} 0)`;
    const transform = strip.transform === undefined ? shift : `${shift} ${strip.transform}`;
    for (const [index, layer] of layers.entries()) {
      if (layer.opacity <= 0.001 || layer.dasharray === 0) continue;
      rows[Math.floor(k / columns)]?.push({
        key: `${k}.${index}`,
        d: strip.paths[layer.path] ?? '',
        transform,
        dasharray:
          typeof layer.dasharray === 'number'
            ? `${round(layer.dasharray)} 200`
            : `${round(layer.dasharray[0])} ${round(layer.dasharray[1])}`,
        dashoffset: round(layer.dashoffset),
        opacity: round(layer.opacity),
      });
    }
  });
  return rows;
}
