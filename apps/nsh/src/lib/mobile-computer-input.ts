export const MOBILE_ZOOM_MIN = 1;
export const MOBILE_ZOOM_MAX = 4;

const TAP_MAX_MOVE_PX = 12;
const LONG_PRESS_MIN_MS = 450;
const PINCH_RATIO_THRESHOLD = 0.06;
const MONOSPACE_CHAR_WIDTH_RATIO = 0.6;
const TERMINAL_MIN_READABLE_FONT_PX = 10;
const TERMINAL_MAX_FONT_PX = 16;

export interface PinchZoomInput {
  currentScale: number;
  currentTx: number;
  currentTy: number;
  pinchRatio: number;
  focalX: number;
  focalY: number;
  viewportWidth: number;
  viewportHeight: number;
}

export interface ZoomTransform {
  scale: number;
  tx: number;
  ty: number;
}

export interface CanvasPointInput {
  clientX: number;
  clientY: number;
  boxLeft: number;
  boxTop: number;
  boxWidth: number;
  boxHeight: number;
  remoteWidth: number;
  remoteHeight: number;
}

export interface TouchGestureInput {
  fingerCount: number;
  durationMs: number;
  movePx: number;
  pinchRatio: number;
  scale: number;
}

export type TouchGestureKind = 'tap' | 'long_press' | 'drag' | 'pan' | 'pinch' | 'scroll';

export interface MobileScreenLayoutInput {
  viewportWidth: number;
  viewportHeight: number;
  remoteWidth: number;
  remoteHeight: number;
}

export interface MobileScreenLayout {
  fitWidth: number;
  fitHeight: number;
  suggestLandscape: boolean;
}

export interface MobileKeyRowItem {
  id: 'Escape' | 'Tab' | 'Control' | 'Alt' | 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight';
  label: string;
  sticky?: boolean;
  keysym: number;
  ansi: string;
}

export const MOBILE_KEY_ROW_KEYS: readonly MobileKeyRowItem[] = [
  { id: 'Escape', label: 'Esc', keysym: 0xff1b, ansi: '\x1b' },
  { id: 'Tab', label: 'Tab', keysym: 0xff09, ansi: '\t' },
  { id: 'Control', label: 'Ctrl', sticky: true, keysym: 0xffe3, ansi: '' },
  { id: 'Alt', label: 'Alt', sticky: true, keysym: 0xffe9, ansi: '' },
  { id: 'ArrowLeft', label: '←', keysym: 0xff51, ansi: '\x1b[D' },
  { id: 'ArrowUp', label: '↑', keysym: 0xff52, ansi: '\x1b[A' },
  { id: 'ArrowDown', label: '↓', keysym: 0xff54, ansi: '\x1b[B' },
  { id: 'ArrowRight', label: '→', keysym: 0xff53, ansi: '\x1b[C' },
] as const;

export function clampZoomScale(scale: number): number {
  if (!Number.isFinite(scale) || scale <= MOBILE_ZOOM_MIN) return MOBILE_ZOOM_MIN;
  if (scale >= MOBILE_ZOOM_MAX) return MOBILE_ZOOM_MAX;
  return scale;
}

export function computePinchZoomTransform(input: PinchZoomInput): ZoomTransform {
  const prevScale = clampZoomScale(input.currentScale);
  const nextScale = clampZoomScale(prevScale * input.pinchRatio);
  if (nextScale <= MOBILE_ZOOM_MIN) {
    return { scale: MOBILE_ZOOM_MIN, tx: 0, ty: 0 };
  }

  const centerX = input.viewportWidth / 2;
  const centerY = input.viewportHeight / 2;
  const ratio = nextScale / prevScale;
  const rawTx = (input.focalX - centerX) * (1 - ratio) + input.currentTx * ratio;
  const rawTy = (input.focalY - centerY) * (1 - ratio) + input.currentTy * ratio;

  const maxTx = ((nextScale - 1) * input.viewportWidth) / 2;
  const maxTy = ((nextScale - 1) * input.viewportHeight) / 2;

  return {
    scale: nextScale,
    tx: Math.max(-maxTx, Math.min(maxTx, rawTx)),
    ty: Math.max(-maxTy, Math.min(maxTy, rawTy)),
  };
}

export function screenPointToCanvasPoint(input: CanvasPointInput): { x: number; y: number } {
  const width = Math.max(1, input.boxWidth);
  const height = Math.max(1, input.boxHeight);
  const normX = (input.clientX - input.boxLeft) / width;
  const normY = (input.clientY - input.boxTop) / height;
  const x = Math.max(0, Math.min(input.remoteWidth - 1, Math.round(normX * input.remoteWidth)));
  const y = Math.max(0, Math.min(input.remoteHeight - 1, Math.round(normY * input.remoteHeight)));
  return { x, y };
}

export function classifyTouchGesture(input: TouchGestureInput): TouchGestureKind {
  if (input.fingerCount >= 2) {
    return Math.abs(input.pinchRatio - 1) >= PINCH_RATIO_THRESHOLD ? 'pinch' : 'scroll';
  }
  if (input.movePx <= TAP_MAX_MOVE_PX) {
    return input.durationMs >= LONG_PRESS_MIN_MS ? 'long_press' : 'tap';
  }
  return input.scale > MOBILE_ZOOM_MIN ? 'pan' : 'drag';
}

export function computeMobileScreenLayout(input: MobileScreenLayoutInput): MobileScreenLayout {
  const vw = Math.max(1, input.viewportWidth);
  const vh = Math.max(1, input.viewportHeight);
  const rw = Math.max(1, input.remoteWidth);
  const rh = Math.max(1, input.remoteHeight);

  const scale = Math.min(vw / rw, vh / rh);
  const fitWidth = Math.round(rw * scale);
  const fitHeight = Math.round(rh * scale);
  const suggestLandscape = vw < vh && rw / rh >= 1.25;

  return { fitWidth, fitHeight, suggestLandscape };
}

export function resolveMobileKeySequence(
  key: string,
  modifiers?: { ctrl?: boolean; alt?: boolean },
): string {
  const named = MOBILE_KEY_ROW_KEYS.find((item) => item.id === key);
  if (named !== undefined) return named.ansi;

  if (modifiers?.ctrl === true && key.length === 1) {
    const upper = key.toUpperCase().charCodeAt(0);
    if (upper >= 65 && upper <= 90) {
      return String.fromCharCode(upper - 64);
    }
  }
  if (modifiers?.alt === true && key.length === 1) {
    return `\x1b${key}`;
  }
  return key;
}

export function computeTerminalMobileFontSize(
  viewportWidthPx: number,
  targetCols = 80,
): { fontSizePx: number; wrapLines: boolean } {
  const usableWidth = Math.max(1, viewportWidthPx - 16);
  const ideal = Math.floor(usableWidth / (Math.max(1, targetCols) * MONOSPACE_CHAR_WIDTH_RATIO));
  if (ideal < TERMINAL_MIN_READABLE_FONT_PX) {
    return { fontSizePx: TERMINAL_MIN_READABLE_FONT_PX, wrapLines: true };
  }
  return {
    fontSizePx: Math.min(TERMINAL_MAX_FONT_PX, ideal),
    wrapLines: false,
  };
}
