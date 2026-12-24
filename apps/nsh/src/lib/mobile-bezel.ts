import type { CanvasRenderingContext2D } from "nsh";
import { MOBILE_BEZEL_COLORS } from "../ui/surface-tokens";
import type { MobileControlHolder, MobileOs } from "./mobile-device";

const PHONE_ASPECT = 0.482;
const BUTTON_OUTSET = 4;
const FRAME_MIN_W = 176;
const FRAME_MAX_W = 316;
const FRAME_MIN_H = 360;
const FRAME_MAX_H = 656;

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
  canvas: { w: number; h: number };
  frame: RoundedRect;
  screen: RoundedRect;
  island: Rect;
  punchHole: { cx: number; cy: number; r: number };
  statusBarH: number;
  buttonOutset: number;
}

export function computePhoneStage(paneWidth: number, paneHeight: number): PhoneStage {
  const availW = Math.max(FRAME_MIN_W, paneWidth - 28 - BUTTON_OUTSET * 2);
  const availH = Math.max(FRAME_MIN_H, paneHeight - 24);
  const maxW = Math.min(FRAME_MAX_W, availW);
  const maxH = Math.min(FRAME_MAX_H, availH);

  let frameW = Math.min(maxW, Math.round(maxH * PHONE_ASPECT));
  let frameH = Math.round(frameW / PHONE_ASPECT);
  if (frameH > maxH) {
    frameH = maxH;
    frameW = Math.round(frameH * PHONE_ASPECT);
  }

  const bezel = Math.max(8, Math.round(frameW * 0.044));
  const outerR = Math.round(frameW * 0.168);
  const screenW = frameW - bezel * 2;
  const screenH = frameH - bezel * 2;
  const screenR = Math.max(14, outerR - bezel + 1);

  const canvasW = frameW + BUTTON_OUTSET * 2;
  const canvasH = frameH + 4;
  const frameX = BUTTON_OUTSET;
  const frameY = 2;

  const islandW = Math.round(screenW * 0.305);
  const islandH = Math.max(16, Math.round(screenW * 0.088));
  const islandX = Math.round((screenW - islandW) / 2);
  const islandY = Math.max(7, Math.round(screenW * 0.038));

  const punchR = Math.max(4.5, Math.round(screenW * 0.023 * 10) / 10);
  const punchCy = Math.max(14, Math.round(screenW * 0.068));

  const statusBarH = Math.max(28, islandY + islandH + 7);

  return {
    canvas: { w: canvasW, h: canvasH },
    frame: { x: frameX, y: frameY, w: frameW, h: frameH, r: outerR },
    screen: { x: frameX + bezel, y: frameY + bezel, w: screenW, h: screenH, r: screenR },
    island: { x: islandX, y: islandY, w: islandW, h: islandH },
    punchHole: { cx: Math.round(screenW / 2), cy: punchCy, r: punchR },
    statusBarH,
    buttonOutset: BUTTON_OUTSET,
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

  const radii = side === "left" ? [2, 0, 0, 2] : [0, 2, 2, 0];
  cx.beginPath();
  cx.roundRect(x, y, w, h, radii);
  cx.fillStyle = grad;
  cx.fill();

  cx.beginPath();
  const rimX = side === "left" ? x + 0.6 : x + w - 0.6;
  cx.moveTo(rimX, y + 2);
  cx.lineTo(rimX, y + h - 2);
  cx.strokeStyle = MOBILE_BEZEL_COLORS.buttonRim;
  cx.lineWidth = 0.8;
  cx.stroke();
}

export function paintPhoneBezel(
  cx: CanvasRenderingContext2D,
  stage: PhoneStage,
  opts: { os: MobileOs; controlHolder: MobileControlHolder },
) {
  const { frame, screen } = stage;
  const btnW = 3.2;

  if (opts.os === "ios") {
    drawSideButton(cx, frame.x - btnW, frame.y + Math.round(frame.h * 0.145), btnW + 1, Math.round(frame.h * 0.044), "left");
  }
  drawSideButton(cx, frame.x - btnW, frame.y + Math.round(frame.h * 0.222), btnW + 1, Math.round(frame.h * 0.082), "left");
  drawSideButton(cx, frame.x - btnW, frame.y + Math.round(frame.h * 0.324), btnW + 1, Math.round(frame.h * 0.082), "left");
  drawSideButton(cx, frame.x + frame.w - 1, frame.y + Math.round(frame.h * 0.262), btnW + 1, Math.round(frame.h * 0.118), "right");

  const bodyGrad = cx.createLinearGradient(frame.x, frame.y, frame.x + frame.w, frame.y + frame.h);
  bodyGrad.addColorStop(0, MOBILE_BEZEL_COLORS.chassisTop);
  bodyGrad.addColorStop(0.42, MOBILE_BEZEL_COLORS.chassisMid);
  bodyGrad.addColorStop(1, MOBILE_BEZEL_COLORS.chassisBottom);

  cx.beginPath();
  cx.roundRect(frame.x, frame.y, frame.w, frame.h, frame.r);
  cx.fillStyle = bodyGrad;
  cx.fill();

  const rimGrad = cx.createLinearGradient(frame.x, frame.y, frame.x + frame.w, frame.y + frame.h);
  rimGrad.addColorStop(0, MOBILE_BEZEL_COLORS.rimLight);
  rimGrad.addColorStop(0.45, MOBILE_BEZEL_COLORS.rimMid);
  rimGrad.addColorStop(1, MOBILE_BEZEL_COLORS.rimDark);

  cx.beginPath();
  cx.roundRect(frame.x + 0.75, frame.y + 0.75, frame.w - 1.5, frame.h - 1.5, frame.r - 0.75);
  cx.strokeStyle = rimGrad;
  cx.lineWidth = 1.4;
  cx.stroke();

  cx.fillStyle = MOBILE_BEZEL_COLORS.antenna;
  const bandTop = frame.y + Math.round(frame.h * 0.105);
  const bandBottom = frame.y + Math.round(frame.h * 0.885);
  cx.fillRect(frame.x + 0.5, bandTop, 3, 2);
  cx.fillRect(frame.x + frame.w - 3.5, bandTop, 3, 2);
  cx.fillRect(frame.x + 0.5, bandBottom, 3, 2);
  cx.fillRect(frame.x + frame.w - 3.5, bandBottom, 3, 2);

  cx.beginPath();
  cx.roundRect(screen.x - 2, screen.y - 2, screen.w + 4, screen.h + 4, screen.r + 2);
  cx.fillStyle = MOBILE_BEZEL_COLORS.innerBezel;
  cx.fill();

  cx.beginPath();
  cx.roundRect(screen.x - 0.6, screen.y - 0.6, screen.w + 1.2, screen.h + 1.2, screen.r + 0.6);
  cx.strokeStyle =
    opts.controlHolder === "human" ? MOBILE_BEZEL_COLORS.humanLockRim : MOBILE_BEZEL_COLORS.innerRing;
  cx.lineWidth = opts.controlHolder === "human" ? 1.4 : 0.9;
  cx.stroke();
}

export function paintCutoutLens(
  cx: CanvasRenderingContext2D,
  size: { width: number; height: number },
  os: MobileOs,
) {
  const radius = os === "ios" ? Math.max(2.6, size.height * 0.24) : Math.max(2.4, size.height * 0.32);
  const centerX = os === "ios" ? size.width - Math.max(8, size.height * 0.55) : size.width / 2;
  const centerY = size.height / 2;

  cx.beginPath();
  cx.arc(centerX, centerY, radius, 0, Math.PI * 2);
  cx.fillStyle = MOBILE_BEZEL_COLORS.lensOuter;
  cx.fill();

  cx.beginPath();
  cx.arc(centerX, centerY, radius * 0.58, 0, Math.PI * 2);
  cx.fillStyle = MOBILE_BEZEL_COLORS.lensCore;
  cx.fill();

  cx.beginPath();
  cx.arc(centerX - radius * 0.25, centerY - radius * 0.25, Math.max(0.8, radius * 0.22), 0, Math.PI * 2);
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
