import { type CanvasRenderingContext2D, Path2D } from "nsh";
import { clamp, mix } from "./curves";

export const POINTER_ACTS = ["idle", "observe", "click", "drag", "scroll", "text", "key", "navigate", "app", "transfer", "record", "system"] as const;
export type PointerAct = (typeof POINTER_ACTS)[number];

const INK = "#161618";
const PAPER = "#ffffff";
const LIVE = "#f04438";
const SCALE = 0.5;
const TIP = { x: 34, y: 28 };
const MARK = { x: 92, y: 94 };
const FRAMES: Record<PointerAct, number> = {
  idle: 1,
  observe: 60,
  click: 20,
  drag: 48,
  scroll: 36,
  text: 32,
  key: 48,
  navigate: 48,
  app: 48,
  transfer: 40,
  record: 48,
  system: 48,
};
const ONCE: ReadonlySet<PointerAct> = new Set(["click", "key", "navigate", "app", "system"]);
const LOOP_MS = 3_000;
const FPS = 30;

export const actLasts = (act: PointerAct) => (act === "idle" ? 0 : ONCE.has(act) ? (FRAMES[act] / FPS) * 1_000 : LOOP_MS);

export const flightLasts = (points: number) => Math.min(280, 90 + points * 0.6);

const ARROW = (() => {
  const angle = (46 * Math.PI) / 180;
  const length = 58;
  const points = [
    { x: TIP.x, y: TIP.y, r: 4 },
    { x: TIP.x + length * Math.sin(angle), y: TIP.y + length * Math.cos(angle), r: 9 },
    { x: TIP.x + 43 * Math.sin(angle / 2), y: TIP.y + 43 * Math.cos(angle / 2), r: 6 },
    { x: TIP.x, y: TIP.y + length, r: 9 },
  ];
  const path = new Path2D();
  points.forEach((corner, i) => {
    const toward = (to: { x: number; y: number }) => {
      const share = corner.r / Math.hypot(to.x - corner.x, to.y - corner.y);
      return { x: mix(corner.x, to.x, share), y: mix(corner.y, to.y, share) };
    };
    const from = toward(points.at(i - 1)!);
    const onward = toward(points[(i + 1) % points.length]!);
    if (i === 0) path.moveTo(from.x, from.y);
    else path.lineTo(from.x, from.y);
    const pull = (p: { x: number; y: number }) => ({ x: mix(p.x, corner.x, 0.6), y: mix(p.y, corner.y, 0.6) });
    const a = pull(from);
    const b = pull(onward);
    path.bezierCurveTo(a.x, a.y, b.x, b.y, onward.x, onward.y);
  });
  path.closePath();
  return path;
})();

type Key = readonly [frame: number, value: number];
function keyed(frame: number, keys: readonly Key[]): number {
  const next = keys.findIndex(([at]) => at > frame);
  if (next === 0) return keys[0]![1];
  if (next < 0) return keys.at(-1)![1];
  const [from, a] = keys[next - 1]!;
  const [to, b] = keys[next]!;
  const t = clamp((frame - from) / (to - from));
  return mix(a, b, t * t * (3 - 2 * t));
}

function outlined(cx: CanvasRenderingContext2D, width: number, trace: () => void) {
  for (const [color, w] of [
    [PAPER, width + 7.2],
    [INK, width + 1.2],
  ] as const) {
    cx.strokeStyle = color;
    cx.lineWidth = w;
    cx.beginPath();
    trace();
    cx.stroke();
  }
}

function lines(cx: CanvasRenderingContext2D, ...strokes: (readonly (readonly [number, number])[])[]) {
  for (const stroke of strokes) stroke.forEach(([x, y], i) => (i === 0 ? cx.moveTo(x, y) : cx.lineTo(x, y)));
}

const ring = (cx: CanvasRenderingContext2D, x: number, y: number, r: number) => {
  cx.moveTo(x + r, y);
  cx.arc(x, y, r, 0, Math.PI * 2);
};

function dot(cx: CanvasRenderingContext2D, x: number, y: number, r: number, fill: string, line: string, width: number) {
  cx.beginPath();
  ring(cx, x, y, r);
  cx.strokeStyle = line;
  cx.lineWidth = width;
  cx.stroke();
  cx.fillStyle = fill;
  cx.fill();
}

const MARKS: Partial<Record<PointerAct, (cx: CanvasRenderingContext2D, f: number) => void>> = {
  drag(cx, f) {
    [0, 1, 2, 3, 4, 5].forEach((i) => {
      cx.globalAlpha = keyed(f, [[0, 0.45], [8 + i * 4, 1], [30 + i * 2, 1], [47, 0.45]]);
      dot(cx, i % 2 ? 5 : -5, (Math.floor(i / 2) - 1) * 8, 2.5, INK, PAPER, 6);
    });
  },
  app(cx, f) {
    [0, 1, 2, 3].forEach((i) => {
      const from = 3 + i * 3;
      const grown = keyed(f, [[from, 0.1], [from + 7, 1.15], [from + 12, 1], [38, 1], [47, 0.1]]);
      cx.save();
      cx.globalAlpha = keyed(f, [[from, 0], [from + 2, 1], [40, 1], [47, 0]]);
      cx.translate(i % 2 ? 6 : -6, i > 1 ? 6 : -6);
      cx.scale(grown, grown);
      cx.beginPath();
      cx.roundRect(-4.5, -4.5, 9, 9, 2.5);
      cx.strokeStyle = PAPER;
      cx.lineWidth = 6;
      cx.stroke();
      cx.fillStyle = INK;
      cx.fill();
      cx.restore();
    });
  },
  transfer(cx, f) {
    cx.globalAlpha = keyed(f, [[0, 0.6], [20, 1], [39, 0.6]]);
    for (const way of [-1, 1]) {
      const y = way * keyed(f, [[0, -2], [20, 2], [39, -2]]);
      outlined(cx, 3.4, () => lines(cx, [[way * 6, y - 9], [way * 6, y + 9]], [[way * 6 - 5, y + way * 4], [way * 6, y + way * 9], [way * 6 + 5, y + way * 4]]));
    }
  },
  record(cx, f) {
    cx.save();
    cx.globalAlpha = keyed(f, [[0, 0.9], [30, 0]]);
    cx.strokeStyle = LIVE;
    cx.lineWidth = 2.8;
    cx.beginPath();
    ring(cx, 0, 0, 13 * keyed(f, [[0, 0.6], [30, 1.12]]));
    cx.stroke();
    cx.restore();
    dot(cx, 0, 0, 7.5 * keyed(f, [[0, 1], [12, 0.86], [47, 1]]), LIVE, PAPER, 6);
  },
  system(cx, f) {
    cx.globalAlpha = keyed(f, [[0, 0], [5, 1], [40, 1], [47, 0]]);
    for (const side of [-1, 1]) {
      outlined(cx, 3, () => lines(cx, [[-12, side * 6], [12, side * 6]]));
      dot(cx, side * keyed(f, [[12, 6], [28, -6]]), side * 6, 4.5, PAPER, INK, 3.4);
    }
  },
  observe(cx, f) {
    cx.scale(1, keyed(f, [[46, 1], [50, 0.12], [54, 1]]));
    const lid = () => {
      cx.moveTo(-14, 0);
      cx.bezierCurveTo(-8, -10, 8, -10, 14, 0);
      cx.bezierCurveTo(8, 10, -8, 10, -14, 0);
      cx.closePath();
    };
    outlined(cx, 3.2, lid);
    cx.fillStyle = PAPER;
    cx.beginPath();
    lid();
    cx.fill();
    cx.fillStyle = INK;
    cx.beginPath();
    ring(cx, keyed(f, [[0, 0], [12, -5], [24, -5], [36, 5], [46, 5], [59, 0]]), 0, 4.5);
    cx.fill();
  },
  scroll(cx, f) {
    const wheel = () => {
      cx.moveTo(-8.5, 4.5);
      cx.lineTo(-8.5, -4.5);
      cx.arc(0, -4.5, 8.5, Math.PI, 0);
      cx.lineTo(8.5, 4.5);
      cx.arc(0, 4.5, 8.5, 0, Math.PI);
      cx.closePath();
    };
    outlined(cx, 3.2, wheel);
    cx.fillStyle = PAPER;
    cx.beginPath();
    wheel();
    cx.fill();
    cx.globalAlpha = keyed(f, [[0, 0], [5, 1], [18, 1], [28, 0]]);
    cx.fillStyle = INK;
    cx.beginPath();
    ring(cx, 0, keyed(f, [[0, -7], [22, 6]]), 3);
    cx.fill();
  },
  text(cx, f) {
    if (f >= 16 && f < 31) cx.globalAlpha = 0.2;
    outlined(cx, 3.6, () => lines(cx, [[0, -11], [0, 11]], [[-5, -12], [5, -12]], [[-5, 12], [5, 12]]));
  },
  key(cx, f) {
    cx.globalAlpha = keyed(f, [[0, 0], [5, 1], [40, 1], [47, 0]]);
    cx.translate(0, keyed(f, [[12, 0], [17, 3], [24, 0]]));
    const press = keyed(f, [[12, 1], [17, 0.84], [24, 1.04], [30, 1]]);
    cx.scale(press, press);
    const k = 4.5;
    const out = k + 3.6;
    outlined(cx, 2.8, () => {
      for (const x of [-out, out]) for (const y of [-out, out]) ring(cx, x, y, 3.6);
      lines(cx, [[-k, -out], [-k, out]], [[k, -out], [k, out]], [[-out, -k], [out, -k]], [[-out, k], [out, k]]);
    });
  },
  navigate(cx, f) {
    cx.globalAlpha = keyed(f, [[0, 0], [8, 1], [34, 1], [43, 0]]);
    cx.translate(keyed(f, [[0, -10], [14, 1], [20, 0], [34, 0], [44, 10]]), 0);
    outlined(cx, 3.8, () => lines(cx, [[-10, 0], [10, 0]], [[3, -7], [10, 0], [3, 7]]));
  },
};

function paintArrow(cx: CanvasRenderingContext2D, press: number) {
  cx.save();
  cx.scale(press, press);
  cx.translate(-TIP.x, -TIP.y);
  cx.save();
  cx.shadowColor = "rgba(0,0,0,0.34)";
  cx.shadowBlur = 5;
  cx.shadowOffsetY = 1.5;
  cx.strokeStyle = PAPER;
  cx.lineWidth = 6;
  cx.stroke(ARROW);
  cx.restore();
  cx.fillStyle = INK;
  cx.fill(ARROW);
  const light = cx.createLinearGradient(TIP.x, TIP.y + 10, TIP.x + 44, TIP.y + 33);
  light.addColorStop(0, "rgba(255,255,255,0.32)");
  light.addColorStop(0.4, "rgba(255,255,255,0.15)");
  light.addColorStop(0.8, "rgba(255,255,255,0)");
  cx.fillStyle = light;
  cx.fill(ARROW);
  cx.restore();
}

export function paintPointer(
  cx: CanvasRenderingContext2D,
  at: { x: number; y: number; scale: number; opacity: number },
  act: PointerAct,
  since: number,
  arrow = true,
) {
  if (at.opacity <= 0) return;
  const f = ((since / 1_000) * FPS) % FRAMES[act];
  cx.save();
  cx.globalAlpha = at.opacity;
  cx.lineCap = "round";
  cx.lineJoin = "round";
  cx.translate(at.x, at.y);
  cx.scale(at.scale * SCALE, at.scale * SCALE);
  if (act === "drag") {
    const held = keyed(f, [[0, 0.92], [24, 1.08], [47, 0.92]]);
    cx.save();
    cx.globalAlpha = 0.7;
    cx.strokeStyle = INK;
    cx.lineWidth = 3.5;
    cx.beginPath();
    ring(cx, 0, 0, 15 * held);
    cx.stroke();
    cx.restore();
  }
  if (act === "click") {
    cx.strokeStyle = INK;
    cx.lineWidth = 3;
    for (const [delay, strength] of [[0, 0.85], [4, 0.45]] as const) {
      cx.save();
      cx.globalAlpha = keyed(f, [[0, 0], [delay + 1, strength], [18, 0]]);
      cx.beginPath();
      ring(cx, 0, 0, 22 * keyed(f, [[0, 0.1], [delay + 1, 0.2], [18, 1.18]]));
      cx.stroke();
      cx.restore();
    }
  }
  if (arrow) paintArrow(cx, act === "click" ? keyed(f, [[0, 1], [5, 0.82], [11, 1.05], [16, 1]]) : act === "drag" ? 0.9 : 1);
  const mark = MARKS[act];
  if (mark) {
    cx.translate(MARK.x - TIP.x, MARK.y - TIP.y);
    mark(cx, f);
  }
  cx.restore();
}
