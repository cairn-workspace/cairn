import type { CanvasRenderingContext2D } from "nsh";
import { MOBILE_BEZEL_COLORS } from "../ui/surface-tokens";
import type { MobileOs } from "./mobile-device";
import { type Frame, SEAT, type Stage } from "./takeover-motion";

const PHONE_ASPECT = 0.478;
const BUTTON_OUTSET = 2.5;
const TITANIUM_RIM = 1.5;
const INNER_EDGE_IOS = 4;
const INNER_EDGE_ANDROID = 3.5;
const FRAME_MIN_W = 176;
const FRAME_MAX_W = 276;
const FRAME_MIN_H = 368;
const FRAME_MAX_H = 578;
const SEAT_GAP = 12;
const SAY_GAP = 10;
const FOOT = SEAT_GAP + SEAT.height + SAY_GAP + 18;

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface RoundedRect extends Rect {
  r: number;
}

export interface PhoneStage {
  pane: { w: number; h: number };
  canvas: { x: number; y: number; w: number; h: number };
  frame: RoundedRect;
  localFrame: RoundedRect;
  screen: RoundedRect;
  localScreen: RoundedRect;
  bezel: number;
  island: Rect;
  punchHole: { cx: number; cy: number; r: number };
  statusBarH: number;
  buttonOutset: number;
  seat: Frame;
  hintTop: number;
  takeover: Stage;
}

export function computePhoneStage(paneWidth: number, paneHeight: number, os: MobileOs = "ios"): PhoneStage {
  const availW = Math.max(FRAME_MIN_W, paneWidth - 36 - BUTTON_OUTSET * 2);
  const availH = Math.max(FRAME_MIN_H, paneHeight - FOOT - 24);
  const maxW = Math.min(FRAME_MAX_W, availW);
  const maxH = Math.min(FRAME_MAX_H, availH);

  let frameW = Math.min(maxW, Math.round(maxH * PHONE_ASPECT));
  let frameH = Math.round(frameW / PHONE_ASPECT);
  if (frameH > maxH) {
    frameH = maxH;
    frameW = Math.round(frameH * PHONE_ASPECT);
  }

  const innerEdge = os === "ios" ? INNER_EDGE_IOS : INNER_EDGE_ANDROID;
  const bezel = Math.round((TITANIUM_RIM + innerEdge) * 10) / 10;
  const outerR = Math.round(frameW * (os === "ios" ? 0.152 : 0.122));
  const screenW = Math.round(frameW - bezel * 2);
  const screenH = Math.round(frameH - bezel * 2);
  const screenR = Math.max(14, Math.round(outerR - bezel));

  const frameX = Math.round((paneWidth - frameW) / 2);
  const frameY = Math.max(12, Math.round((paneHeight - frameH - FOOT) / 2));

  const canvasW = Math.ceil(frameW + BUTTON_OUTSET * 2);
  const canvasH = frameH + 4;
  const canvasX = Math.round(frameX - BUTTON_OUTSET);
  const canvasY = frameY - 2;

  const localFrameX = BUTTON_OUTSET;
  const localFrameY = 2;
  const localScreenX = Math.round(localFrameX + bezel);
  const localScreenY = Math.round(localFrameY + bezel);

  const islandW = Math.round(screenW * 0.255);
  const islandH = Math.max(14, Math.round(screenW * 0.064));
  const islandX = Math.round((screenW - islandW) / 2);
  const islandY = Math.max(7, Math.round(screenW * 0.032));

  const punchR = Math.max(3.6, Math.round(screenW * 0.0175 * 10) / 10);
  const punchCy = Math.max(13, Math.round(screenW * 0.058));

  const statusBarH = Math.max(26, islandY + islandH + 6);

  const seat: Frame = {
    x: Math.round((paneWidth - SEAT.width) / 2),
    y: frameY + frameH + SEAT_GAP,
    w: SEAT.width,
    h: SEAT.height,
  };
  const hintTop = seat.y + SEAT.height + SAY_GAP;

  const takeover: Stage = {
    screen: { x: frameX, y: frameY, w: frameW, h: frameH },
    seat,
    narrow: paneWidth < 500,
    corner: outerR + 1.5,
    dock: "pill",
  };

  return {
    pane: { w: paneWidth, h: paneHeight },
    canvas: { x: canvasX, y: canvasY, w: canvasW, h: canvasH },
    frame: { x: frameX, y: frameY, w: frameW, h: frameH, r: outerR },
    localFrame: { x: localFrameX, y: localFrameY, w: frameW, h: frameH, r: outerR },
    screen: { x: Math.round(frameX + bezel), y: Math.round(frameY + bezel), w: screenW, h: screenH, r: screenR },
    localScreen: { x: localScreenX, y: localScreenY, w: screenW, h: screenH, r: screenR },
    bezel,
    island: { x: islandX, y: islandY, w: islandW, h: islandH },
    punchHole: { cx: Math.round(screenW / 2), cy: punchCy, r: punchR },
    statusBarH,
    buttonOutset: BUTTON_OUTSET,
    seat,
    hintTop,
    takeover,
  };
}

function drawSideButton(
  cx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  side: "left" | "right",
) {
  const grad = cx.createLinearGradient(x, y, x, y + h);
  grad.addColorStop(0, MOBILE_BEZEL_COLORS.buttonTop);
  grad.addColorStop(0.5, MOBILE_BEZEL_COLORS.chassisMid);
  grad.addColorStop(1, MOBILE_BEZEL_COLORS.buttonBottom);

  const radii = side === "left" ? [1.2, 0, 0, 1.2] : [0, 1.2, 1.2, 0];
  cx.beginPath();
  cx.roundRect(x, y, w, h, radii);
  cx.fillStyle = grad;
  cx.fill();

  cx.beginPath();
  const rimX = side === "left" ? x + 0.4 : x + w - 0.4;
  cx.moveTo(rimX, y + 1.5);
  cx.lineTo(rimX, y + h - 1.5);
  cx.strokeStyle = MOBILE_BEZEL_COLORS.buttonRim;
  cx.lineWidth = 0.6;
  cx.stroke();
}

export function paintPhoneBezel(
  cx: CanvasRenderingContext2D,
  stage: PhoneStage,
  opts: { os: MobileOs },
) {
  const { localFrame: frame, localScreen: screen } = stage;
  const btnW = 1.8;

  if (opts.os === "ios") {
    drawSideButton(cx, frame.x - btnW, frame.y + Math.round(frame.h * 0.148), btnW + 0.6, Math.round(frame.h * 0.036), "left");
  }
  drawSideButton(cx, frame.x - btnW, frame.y + Math.round(frame.h * 0.22), btnW + 0.6, Math.round(frame.h * 0.072), "left");
  drawSideButton(cx, frame.x - btnW, frame.y + Math.round(frame.h * 0.312), btnW + 0.6, Math.round(frame.h * 0.072), "left");
  drawSideButton(cx, frame.x + frame.w - 0.6, frame.y + Math.round(frame.h * 0.258), btnW + 0.6, Math.round(frame.h * 0.104), "right");

  const bodyGrad = cx.createLinearGradient(frame.x, frame.y, frame.x + frame.w, frame.y + frame.h);
  bodyGrad.addColorStop(0, MOBILE_BEZEL_COLORS.chassisTop);
  bodyGrad.addColorStop(0.45, MOBILE_BEZEL_COLORS.chassisMid);
  bodyGrad.addColorStop(1, MOBILE_BEZEL_COLORS.chassisBottom);

  cx.beginPath();
  cx.roundRect(frame.x, frame.y, frame.w, frame.h, frame.r);
  cx.fillStyle = bodyGrad;
  cx.fill();

  const innerX = frame.x + TITANIUM_RIM;
  const innerY = frame.y + TITANIUM_RIM;
  const innerW = frame.w - TITANIUM_RIM * 2;
  const innerH = frame.h - TITANIUM_RIM * 2;
  const innerR = Math.max(14, frame.r - TITANIUM_RIM);
  cx.beginPath();
  cx.roundRect(innerX, innerY, innerW, innerH, innerR);
  cx.fillStyle = MOBILE_BEZEL_COLORS.innerBezel;
  cx.fill();

  const rimGrad = cx.createLinearGradient(frame.x, frame.y, frame.x + frame.w, frame.y + frame.h);
  rimGrad.addColorStop(0, MOBILE_BEZEL_COLORS.rimLight);
  rimGrad.addColorStop(0.45, MOBILE_BEZEL_COLORS.rimMid);
  rimGrad.addColorStop(1, MOBILE_BEZEL_COLORS.rimDark);

  cx.beginPath();
  cx.roundRect(frame.x + 0.6, frame.y + 0.6, frame.w - 1.2, frame.h - 1.2, frame.r - 0.6);
  cx.strokeStyle = rimGrad;
  cx.lineWidth = 1.1;
  cx.stroke();

  cx.fillStyle = MOBILE_BEZEL_COLORS.antenna;
  const bandTop = frame.y + Math.round(frame.h * 0.105);
  const bandBottom = frame.y + Math.round(frame.h * 0.885);
  cx.fillRect(frame.x + 0.2, bandTop, TITANIUM_RIM, 1.4);
  cx.fillRect(frame.x + frame.w - TITANIUM_RIM - 0.2, bandTop, TITANIUM_RIM, 1.4);
  cx.fillRect(frame.x + 0.2, bandBottom, TITANIUM_RIM, 1.4);
  cx.fillRect(frame.x + frame.w - TITANIUM_RIM - 0.2, bandBottom, TITANIUM_RIM, 1.4);

  cx.beginPath();
  cx.roundRect(screen.x - 0.4, screen.y - 0.4, screen.w + 0.8, screen.h + 0.8, screen.r + 0.4);
  cx.strokeStyle = MOBILE_BEZEL_COLORS.innerRing;
  cx.lineWidth = 0.7;
  cx.stroke();
}

export function paintCutoutLens(
  cx: CanvasRenderingContext2D,
  size: { width: number; height: number },
  os: MobileOs,
) {
  const radius = os === "ios" ? Math.max(2.1, size.height * 0.22) : Math.max(2, size.height * 0.3);
  const centerX = os === "ios" ? size.width - Math.max(6.5, size.height * 0.54) : size.width / 2;
  const centerY = size.height / 2;

  cx.beginPath();
  cx.arc(centerX, centerY, radius, 0, Math.PI * 2);
  cx.fillStyle = MOBILE_BEZEL_COLORS.lensOuter;
  cx.fill();

  cx.beginPath();
  cx.arc(centerX, centerY, radius * 0.56, 0, Math.PI * 2);
  cx.fillStyle = MOBILE_BEZEL_COLORS.lensCore;
  cx.fill();

  cx.beginPath();
  cx.arc(centerX - radius * 0.25, centerY - radius * 0.25, Math.max(0.7, radius * 0.22), 0, Math.PI * 2);
  cx.fillStyle = MOBILE_BEZEL_COLORS.lensGlint;
  cx.fill();
}

export function paintStatusBarIcons(cx: CanvasRenderingContext2D, size: { width: number; height: number }) {
  cx.save();
  cx.scale(size.width / 54, size.height / 12);

  cx.fillStyle = MOBILE_BEZEL_COLORS.statusInk;
  const barHeights = [3.4, 5.2, 7.1, 9];
  for (let i = 0; i < barHeights.length; i += 1) {
    const h = barHeights[i]!;
    cx.beginPath();
    cx.roundRect(1 + i * 3.4, 10.5 - h, 2.2, h, 0.8);
    cx.fill();
  }

  const wifiX = 22.5;
  const wifiY = 9.6;
  cx.strokeStyle = MOBILE_BEZEL_COLORS.statusInk;
  cx.lineCap = "round";
  cx.lineWidth = 1.25;
  for (const r of [6.2, 3.8]) {
    cx.beginPath();
    cx.arc(wifiX, wifiY, r, -Math.PI * 0.78, -Math.PI * 0.22);
    cx.stroke();
  }
  cx.beginPath();
  cx.arc(wifiX, wifiY - 0.5, 1.15, 0, Math.PI * 2);
  cx.fill();

  const bx = 33.5;
  const by = 2.1;
  const bw = 17.5;
  const bh = 8.2;
  cx.beginPath();
  cx.roundRect(bx, by, bw, bh, 2.4);
  cx.strokeStyle = MOBILE_BEZEL_COLORS.statusMuted;
  cx.lineWidth = 1.1;
  cx.stroke();

  cx.beginPath();
  cx.roundRect(bx + 1.6, by + 1.6, bw - 4.4, bh - 3.2, 1.1);
  cx.fillStyle = MOBILE_BEZEL_COLORS.batteryFill;
  cx.fill();

  cx.beginPath();
  cx.roundRect(bx + bw + 0.9, by + 2.4, 1.5, 3.4, [0, 1, 1, 0]);
  cx.fillStyle = MOBILE_BEZEL_COLORS.statusMuted;
  cx.fill();

  cx.restore();
}

export function paintHomeActionIcon(
  cx: CanvasRenderingContext2D,
  size: { width: number; height: number },
  color: string,
) {
  cx.save();
  cx.scale(size.width / 16, size.height / 16);
  cx.strokeStyle = color;
  cx.lineWidth = 1.4;
  cx.lineCap = "round";
  cx.lineJoin = "round";

  cx.beginPath();
  cx.moveTo(2.4, 7.6);
  cx.lineTo(8, 2.6);
  cx.lineTo(13.6, 7.6);
  cx.stroke();

  cx.beginPath();
  cx.moveTo(4.2, 6.7);
  cx.lineTo(4.2, 12.6);
  cx.quadraticCurveTo(4.2, 13.4, 5, 13.4);
  cx.lineTo(11, 13.4);
  cx.quadraticCurveTo(11.8, 13.4, 11.8, 12.6);
  cx.lineTo(11.8, 6.7);
  cx.stroke();

  cx.restore();
}
