import type { Bounds } from "nsh";

const EDGE = 12;

export function anchorWithin(target: Bounds, box: number, area: { left: number; width: number }): { anchor: Bounds; width: number } {
  const width = Math.min(box, area.width - EDGE * 2);
  const from = area.left + EDGE + width / 2;
  const to = area.left + area.width - EDGE - width / 2;
  const middle = Math.max(from, Math.min(to, target.origin.x + target.size.width / 2));
  return { width, anchor: { origin: { x: middle, y: target.origin.y }, size: { width: 0, height: target.size.height } } };
}
