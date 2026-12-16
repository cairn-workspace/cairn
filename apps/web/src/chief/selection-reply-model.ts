export const SCROLL_DISMISS = 100;
export const SETTLE_MS = 250;
export const HINT_STORAGE_KEY = 'cairn.selectionQuoteHint';
export const HINT_MAX_SHOWN = 3;
export const HINT_MAX_USES = 2;

export type SelectionInputMode = 'keyboard' | 'touch';

export interface SelectionHintState {
  shown: number;
  used: number;
}

export type SelectionHintStorage = Pick<Storage, 'getItem' | 'setItem'>;

function nonNegativeInt(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0;
}

export function readSelectionHintState(storage: SelectionHintStorage | null): SelectionHintState {
  if (storage === null) return { shown: 0, used: 0 };
  try {
    const raw = storage.getItem(HINT_STORAGE_KEY);
    if (raw === null) return { shown: 0, used: 0 };
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return { shown: 0, used: 0 };
    const record = parsed as Record<string, unknown>;
    return {
      shown: nonNegativeInt(record.shown),
      used: nonNegativeInt(record.used),
    };
  } catch {
    return { shown: 0, used: 0 };
  }
}

export function writeSelectionHintState(
  storage: SelectionHintStorage | null,
  state: SelectionHintState,
): boolean {
  if (storage === null) return false;
  try {
    storage.setItem(HINT_STORAGE_KEY, JSON.stringify(state));
    return true;
  } catch {
    return false;
  }
}

export function shouldShowSelectionHint(state: SelectionHintState): boolean {
  return state.used < HINT_MAX_USES && state.shown < HINT_MAX_SHOWN;
}

export function claimSelectionHintShow(storage: SelectionHintStorage | null): boolean {
  const current = readSelectionHintState(storage);
  if (!shouldShowSelectionHint(current)) return false;
  writeSelectionHintState(storage, { ...current, shown: current.shown + 1 });
  return true;
}

export function recordSelectionShortcutUse(
  storage: SelectionHintStorage | null,
): SelectionHintState {
  const current = readSelectionHintState(storage);
  const next = { ...current, used: current.used + 1 };
  writeSelectionHintState(storage, next);
  return next;
}

export function replyableText(raw: string): string | null {
  const text = raw.trim();
  return text.length < 2 ? null : text;
}

export function scrolledAway(shownTop: number, currentTop: number): boolean {
  return Math.abs(currentTop - shownTop) > SCROLL_DISMISS;
}

interface SelectionTrackerOptions<T> {
  targetOf: () => T | null;
  setTarget: (target: T | null, mode: SelectionInputMode) => void;
  initialMode?: SelectionInputMode;
  timers: {
    setTimeout: (callback: () => void, ms: number) => number;
    clearTimeout: (id: number) => void;
  };
}

export function createSelectionTracker<T>({
  targetOf,
  setTarget,
  initialMode = 'keyboard',
  timers,
}: SelectionTrackerOptions<T>) {
  let timer: number | null = null;
  let dragging = false;
  let mode: SelectionInputMode = initialMode;
  const cancel = () => {
    if (timer !== null) timers.clearTimeout(timer);
    timer = null;
  };
  const read = () => {
    cancel();
    setTarget(targetOf(), mode);
  };
  return {
    cancel,
    selectionChange(collapsed: boolean) {
      if (collapsed) {
        cancel();
        setTarget(null, mode);
        return;
      }
      if (dragging) return;
      cancel();
      timer = timers.setTimeout(read, SETTLE_MS);
    },
    pointerDown(pointerType: string, insideFloating: boolean) {
      if (insideFloating) return;
      mode = pointerType === 'touch' || pointerType === 'pen' ? 'touch' : 'keyboard';
      dragging = pointerType === 'mouse';
      if (dragging) {
        cancel();
        setTarget(null, mode);
      }
    },
    pointerUp(pointerType: string) {
      if (!dragging || pointerType !== 'mouse') return;
      dragging = false;
      read();
    },
  };
}
