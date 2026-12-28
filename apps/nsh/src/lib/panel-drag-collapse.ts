import { signal } from "nsh";

export const panelResizing = signal(false);

const DRAG_COLLAPSE_FLOOR_RATIO = 0.45;
const DRAG_COLLAPSE_THRESHOLD_RATIO = 0.68;
const DRAG_DAMPING_FACTOR = 0.55;

export interface PanelDragCollapseOutcome {
  readonly collapsed: boolean;
  readonly panelSize: number;
  readonly restoreWidth: number;
  readonly dampedShift: number;
  readonly opacity: number;
}

export function dragCollapseFloor(minSize: number): number {
  return Math.max(48, Math.round(minSize * DRAG_COLLAPSE_FLOOR_RATIO));
}

export function dragCollapseThreshold(minSize: number): number {
  return Math.max(dragCollapseFloor(minSize) + 12, Math.round(minSize * DRAG_COLLAPSE_THRESHOLD_RATIO));
}

export function evaluatePanelDragCollapse(input: {
  readonly size: number;
  readonly minSize: number;
  readonly maxSize: number;
  readonly lastValidWidth: number;
  readonly side: "left" | "right";
}): PanelDragCollapseOutcome {
  const clampedValid = Math.max(input.minSize, Math.min(input.maxSize, input.lastValidWidth));
  if (input.size >= input.minSize) {
    const width = Math.min(input.maxSize, input.size);
    return { collapsed: false, panelSize: width, restoreWidth: width, dampedShift: 0, opacity: 1 };
  }
  const threshold = dragCollapseThreshold(input.minSize);
  if (input.size <= threshold) {
    return { collapsed: true, panelSize: clampedValid, restoreWidth: clampedValid, dampedShift: 0, opacity: 1 };
  }
  const span = Math.max(1, input.minSize - threshold);
  const overshoot = input.minSize - input.size;
  const progress = Math.min(1, Math.max(0, overshoot / span));
  const dampedOvershoot = Math.round(overshoot * DRAG_DAMPING_FACTOR);
  const dampedShift = input.side === "left" ? -dampedOvershoot : dampedOvershoot;
  const opacity = Number((1 - progress * 0.45).toFixed(3));
  return { collapsed: false, panelSize: input.size, restoreWidth: clampedValid, dampedShift, opacity };
}

export function settlePanelDragWidth(
  currentSize: number,
  minSize: number,
  maxSize: number,
  lastValidWidth: number,
): number {
  const clampedValid = Math.max(minSize, Math.min(maxSize, lastValidWidth));
  if (currentSize < minSize) return clampedValid;
  return Math.min(maxSize, currentSize);
}
