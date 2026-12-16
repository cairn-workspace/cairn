export const SCROLL_DISMISS = 100;
export const SETTLE_MS = 250;

export function replyableText(raw: string): string | null {
  const text = raw.trim();
  return text.length < 2 ? null : text;
}

export function scrolledAway(shownTop: number, currentTop: number): boolean {
  return Math.abs(currentTop - shownTop) > SCROLL_DISMISS;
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
