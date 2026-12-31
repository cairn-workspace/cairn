import { type CanvasRenderingContext2D, Path2D } from "nsh";
import { bezier, clamp, mix, span } from "./curves";

export const TAKEOVER_MS = 350;
const STROKE = 3;
const CORNER = 13;
const HALF = 21;
export const SEAT = { width: 240, height: 42, inset: 4, thumb: 116 } as const;
export const COMPUTER_WIDE_FROM = 500;
export const COMPUTER_SEAT_GAP = 8;
export const COMPUTER_SAY_GAP = 12;
export const COMPUTER_FOOT = COMPUTER_SEAT_GAP + SEAT.height + COMPUTER_SAY_GAP + 18;

export interface Frame {
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface Stage {
  screen: Frame;
  seat: Frame;
  narrow: boolean;
  corner?: number;
}

export function computeComputerStage(
  width: number,
  height: number,
  ratio: number,
  opts?: { bottomReserve?: number; seatWidth?: number; seatHeight?: number },
): Stage {
  const isWide = width >= COMPUTER_WIDE_FROM;
  const side = isWide ? 32 : 18;
  const seatW = opts?.seatWidth ?? SEAT.width;
  const seatH = opts?.seatHeight ?? SEAT.height;
  const foot = COMPUTER_FOOT + Math.max(0, opts?.bottomReserve ?? 0);
  const w = Math.min(
    Math.max(seatW, width - side * 2),
    Math.round(Math.max(150, height - foot - 40) * ratio),
    1440,
  );
  const h = Math.round(w / ratio);
  const x = Math.round((width - w) / 2);
  const y = Math.max(12, Math.round((height - h - foot) / 2));
  return {
    screen: { x, y, w, h },
    seat: { x: Math.round((width - seatW) / 2), y: y + h + COMPUTER_SEAT_GAP, w: seatW, h: seatH },
    narrow: !isWide,
  };
}
type Rgb = readonly [number, number, number];
export interface TakeoverPalette {
  frame?: Rgb;
  ink: Rgb;
  paper: Rgb;
  pill: Rgb;
  resting: Rgb;
  restingOnInk: Rgb;
}

const gentle = bezier(0.32, 0.72, 0, 1);
const even = bezier(0.42, 0, 0.58, 1);

const shade = (from: Rgb, to: Rgb, t: number): Rgb => [
  Math.round(mix(from[0], to[0], t)),
  Math.round(mix(from[1], to[1], t)),
  Math.round(mix(from[2], to[2], t)),
];
export const css = (color: Rgb) => `rgb(${color.join(",")})`;

export const pointerHome = (t: number) => gentle(span(t, 0, 240));
export const thumbAt = (t: number) => gentle(span(t, 30, 300));
const inverted = (t: number) => span(t, 35, 80);

export function seatInk(t: number, seat: "cairn" | "owner", palette: TakeoverPalette): string {
  const g = inverted(t);
  const chosen = seat === "owner" ? thumbAt(t) : 1 - thumbAt(t);
  const idle = shade(palette.resting, palette.restingOnInk, g);
  return css(shade(idle, shade(palette.paper, palette.ink, g), clamp(chosen * 1.6 - 0.3)));
}

function base({ screen, seat, narrow, corner: customCorner }: Stage, m: number, single = false) {
  const corner = customCorner ?? CORNER;
  const left = screen.x - STROKE;
  const right = screen.x + screen.w + STROKE;
  const bottom = screen.y + screen.h;
  const x0 = mix(seat.x, narrow ? left : seat.x - 6, m);
  const x1 = mix(seat.x + seat.w, narrow ? right : seat.x + seat.w + 6, m);
  const y0 = mix(seat.y, narrow ? bottom - Math.max(14, corner) : bottom, m);
  const y1 = mix(seat.y + seat.h, seat.y + seat.h + (single ? 6 : 2), m);
  const half = Math.round(seat.h / 2);
  const top = half * (1 - span(m, 0, 0.55));
  const ear = narrow ? 0 : 20 * span(m, 0.5, 1);
  const narrowLow = customCorner ? Math.max(14, Math.min(24, Math.round(corner * 0.62))) : 14;
  const wideLow = single ? Math.min(24, half + 6) : 20;
  const low = mix(half, narrow ? narrowLow : wideLow, m);
  const path = new Path2D();
  if (ear > 0) {
    path.moveTo(x0 - ear, y0);
    path.bezierCurveTo(x0 - ear * 0.35, y0, x0, y0 + ear * 0.35, x0, y0 + ear);
  } else {
    path.moveTo(x0 + top, y0);
    path.quadraticCurveTo(x0, y0, x0, y0 + top);
  }
  path.lineTo(x0, y1 - low);
  path.quadraticCurveTo(x0, y1, x0 + low, y1);
  path.lineTo(x1 - low, y1);
  path.quadraticCurveTo(x1, y1, x1, y1 - low);
  if (ear > 0) {
    path.lineTo(x1, y0 + ear);
    path.bezierCurveTo(x1, y0 + ear * 0.35, x1 + ear * 0.35, y0, x1 + ear, y0);
  } else {
    path.lineTo(x1, y0 + top);
    path.quadraticCurveTo(x1, y0, x1 - top, y0);
  }
  path.closePath();
  return { path, x0, x1, y0, y1 };
}

function poured({ x0, x1, y0, y1 }: { x0: number; x1: number; y0: number; y1: number }, t: number): Path2D {
  const rise = span(t, 0, 60);
  const level = mix(y1 + 14, y0 - 16, rise);
  const bulge = 12 * Math.sin(Math.PI * rise);
  const path = new Path2D();
  path.moveTo(x0 - 40, y1 + 30);
  path.lineTo(x0 - 40, level + bulge);
  path.quadraticCurveTo((x0 + x1) / 2, level - bulge * 1.6, x1 + 40, level + bulge);
  path.lineTo(x1 + 40, y1 + 30);
  path.closePath();
  return path;
}

function halfFrame({ screen, corner: customCorner }: Stage, side: -1 | 1) {
  const corner = customCorner ?? CORNER;
  const half = STROKE / 2;
  const middle = screen.x + screen.w / 2;
  const x = side < 0 ? screen.x - half : screen.x + screen.w + half;
  const top = screen.y - half;
  const bottom = screen.y + screen.h + half;
  const turn = side * corner;
  const path = new Path2D();
  path.moveTo(middle, bottom);
  path.lineTo(x - turn, bottom);
  path.arcTo(x, bottom, x, bottom - corner, corner);
  path.lineTo(x, top + corner);
  path.arcTo(x, top, x - turn, top, corner);
  path.lineTo(middle, top);
  const straight = (screen.w + STROKE - corner * 2) + (screen.h + STROKE - corner * 2);
  return { path, length: straight + Math.PI * corner };
}

export type TakeoverCanvasContext = Pick<
  CanvasRenderingContext2D,
  | "fillStyle"
  | "strokeStyle"
  | "lineWidth"
  | "save"
  | "restore"
  | "clip"
  | "fill"
  | "stroke"
  | "setLineDash"
  | "beginPath"
  | "closePath"
  | "arc"
>;

export function paintTakeover(
  cx: TakeoverCanvasContext,
  stage: Stage,
  t: number,
  palette: TakeoverPalette,
  opts?: { singleCapsule?: boolean },
) {
  const { seat } = stage;
  const single = Boolean(opts?.singleCapsule);
  if (!single && t <= 70) {
    cx.fillStyle = css(palette.pill);
    const pill = base(stage, 0).path;
    cx.fill(pill);
  }
  if (t > 0) {
    const frameColor = palette.frame ?? palette.ink;
    const chin = base(stage, gentle(span(t, 40, 150)), single);
    cx.save();
    cx.clip(poured(chin, t));
    cx.fillStyle = css(frameColor);
    cx.fill(chin.path);
    if (single) {
      const inset = 0.5;
      const x = seat.x + inset;
      const y = seat.y + inset;
      const w = Math.max(seat.h, seat.w - inset * 2);
      const r = seat.h / 2 - inset;
      cx.fillStyle = css(palette.paper);
      cx.beginPath();
      cx.arc(x + r, y + r, r, Math.PI / 2, Math.PI * 1.5);
      cx.arc(x + w - r, y + r, r, -Math.PI / 2, Math.PI / 2);
      cx.closePath();
      cx.fill();
    }
    cx.restore();
    const drawn = even(span(t, 50, TAKEOVER_MS));
    if (drawn > 0) {
      cx.strokeStyle = css(frameColor);
      cx.lineWidth = STROKE;
      for (const side of [-1, 1] as const) {
        const { path, length } = halfFrame(stage, side);
        cx.setLineDash(drawn < 1 ? [length * drawn, length] : []);
        cx.stroke(path);
      }
      cx.setLineDash([]);
    }
  }
  if (!single) {
    const slid = thumbAt(t);
    const squeeze = SEAT.thumb * (1 - 0.06 * Math.sin(Math.PI * slid));
    const x = seat.x + SEAT.inset + SEAT.thumb * slid + (SEAT.thumb - squeeze) / 2;
    const r = HALF - SEAT.inset;
    const y = seat.y + SEAT.inset;
    cx.fillStyle = css(shade(palette.ink, palette.paper, inverted(t)));
    cx.beginPath();
    cx.arc(x + r, y + r, r, Math.PI / 2, Math.PI * 1.5);
    cx.arc(x + squeeze - r, y + r, r, -Math.PI / 2, Math.PI / 2);
    cx.closePath();
    cx.fill();
  }
}
