const NEAR_END_PX = 48;

export function endInView(scroll: { offset: number; viewport: number; content: number }): boolean | null {
  if (scroll.viewport === 0) return null;
  return scroll.offset + scroll.viewport >= scroll.content - NEAR_END_PX;
}

export const keepsHold = (held: boolean, scroll: { atEnd: boolean; moved: number }): boolean => held && !(scroll.atEnd && scroll.moved > 1);

interface Place {
  y: number;
  height: number;
}

export function staysPinned(pinned: boolean, atEnd: boolean, before: Place, now: Place): boolean {
  if (atEnd) return true;
  const readerMovedUp = now.y < before.y - 1 && now.height === before.height;
  return pinned && !readerMovedUp;
}

const OPENING_MS = 600;
const LAST_ROW_PX = 96;

export function afterGrowth(pressed: { at: number; fromEnd: number }, now: number): "jump" | "glide" | "stay" {
  if (now - pressed.at >= OPENING_MS) return "jump";
  return pressed.fromEnd < LAST_ROW_PX ? "glide" : "stay";
}
const PAGE_FOOT = 20;
export const footUnderDock = (dock: number): number => Math.max(0, dock - 12);
export const endOffset = (page: { top: number; dock: number; viewport: number }): number =>
  Math.max(0, page.top + footUnderDock(page.dock) + PAGE_FOOT - page.viewport);
