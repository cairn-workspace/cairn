export const SCROLL_DISMISS = 100;
export const SETTLE_MS = 250;

export function replyableText(raw: string): string | null {
  const text = raw.trim();
  return text.length < 2 ? null : text;
}

export function scrolledAway(shownTop: number, currentTop: number): boolean {
  return Math.abs(currentTop - shownTop) > SCROLL_DISMISS;
}

export interface VerticalSpan {
  top: number;
  bottom: number;
}

export function visibleConversationBounds(
  conversation: VerticalSpan,
  obstacleTop: number | null | undefined,
): { bounds: VerticalSpan; bottomInset: number } {
  const bottomInset =
    obstacleTop != null && obstacleTop < conversation.bottom
      ? Math.ceil(conversation.bottom - obstacleTop)
      : 0;
  return {
    bounds: { top: conversation.top, bottom: conversation.bottom - bottomInset },
    bottomInset,
  };
}

export function chooseSelectionPopupSide(input: {
  selectionRect: VerticalSpan;
  firstLineRect: VerticalSpan | null;
  popupHeight: number;
  bounds: VerticalSpan;
  sideOffset?: number;
  collisionPadding?: number;
}): 'top' | 'bottom' {
  const sideOffset = input.sideOffset ?? 6;
  const padding = input.collisionPadding ?? 12;
  const height = Math.max(1, input.popupHeight);
  const aboveBottom = input.selectionRect.top - sideOffset;
  const aboveTop = aboveBottom - height;
  const spaceAbove = aboveBottom - (input.bounds.top + padding);
  const spaceBelow = input.bounds.bottom - (input.selectionRect.bottom + sideOffset);
  const startsBelowFirstLine =
    input.firstLineRect !== null && input.selectionRect.top >= input.firstLineRect.bottom - 2;
  const overlapsFirstLine =
    input.firstLineRect !== null &&
    aboveTop < input.firstLineRect.bottom &&
    aboveBottom > input.firstLineRect.top;
  const clipsTop = aboveTop < input.bounds.top + padding;
  if (startsBelowFirstLine || overlapsFirstLine || clipsTop) {
    return spaceBelow >= height || spaceBelow >= spaceAbove ? 'bottom' : 'top';
  }
  return 'top';
}

interface SelectionTrackerOptions<T> {
  targetOf: () => T | null;
  setTarget: (target: T | null, isTouch?: boolean) => void;
  floatingHasFocus: () => boolean;
  timers: {
    setTimeout: (callback: () => void, ms: number) => number;
    clearTimeout: (id: number) => void;
  };
}

export function createSelectionTracker<T>({
  targetOf,
  setTarget,
  floatingHasFocus,
  timers,
}: SelectionTrackerOptions<T>) {
  let timer: number | null = null;
  let dragging = false;
  let touch = false;
  const cancel = () => {
    if (timer !== null) timers.clearTimeout(timer);
    timer = null;
  };
  const read = () => {
    cancel();
    if (floatingHasFocus()) return;
    setTarget(targetOf(), touch);
  };
  return {
    cancel,
    selectionChange(collapsed: boolean) {
      if (floatingHasFocus()) return;
      if (collapsed) {
        cancel();
        setTarget(null, touch);
        return;
      }
      if (dragging) return;
      cancel();
      timer = timers.setTimeout(read, SETTLE_MS);
    },
    pointerDown(pointerType: string, insideFloating: boolean) {
      if (insideFloating) return;
      touch = pointerType === 'touch' || pointerType === 'pen';
      dragging = pointerType === 'mouse';
      if (dragging) setTarget(null, false);
    },
    pointerUp(pointerType: string) {
      if (!dragging || pointerType !== 'mouse') return;
      dragging = false;
      read();
    },
  };
}
