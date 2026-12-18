const POST_COMPOSITION_END_MS = 80;
const IME_PROCESS_KEY_CODE = 229;

interface ImeNativeKeyboardLike {
  isComposing?: boolean | undefined;
  keyCode?: number | undefined;
  which?: number | undefined;
  target?: EventTarget | null | undefined;
}

export interface ImeKeyboardLike {
  key: string;
  isComposing?: boolean | undefined;
  keyCode?: number | undefined;
  which?: number | undefined;
  target?: EventTarget | null | undefined;
  currentTarget?: EventTarget | null | undefined;
  nativeEvent?: ImeNativeKeyboardLike | undefined;
}

export interface CompositionGuard {
  onCompositionStart: () => void;
  onCompositionUpdate: () => void;
  onCompositionEnd: () => void;
  onCompositionCancel: () => void;
  onInput: (isComposing: boolean) => void;
  onKeyUp: () => void;
  onBlur: () => void;
  isComposingKeyDown: (event: ImeKeyboardLike) => boolean;
}

const defaultClock = () =>
  typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();

export function isImeKeyEvent(event: ImeKeyboardLike): boolean {
  const native = event.nativeEvent ?? event;
  return (
    native.isComposing === true ||
    event.isComposing === true ||
    native.keyCode === IME_PROCESS_KEY_CODE ||
    native.which === IME_PROCESS_KEY_CODE ||
    event.keyCode === IME_PROCESS_KEY_CODE ||
    event.which === IME_PROCESS_KEY_CODE ||
    event.key === 'Process'
  );
}

export function createCompositionGuard(now: () => number = defaultClock): CompositionGuard {
  let composing = false;
  let sawComposingEnter = false;
  let pendingTrailingEndAt: number | null = null;
  let consumedEvent: object | null = null;

  return {
    onCompositionStart() {
      composing = true;
      sawComposingEnter = false;
      pendingTrailingEndAt = null;
      consumedEvent = null;
    },
    onCompositionUpdate() {
      composing = true;
      sawComposingEnter = false;
    },
    onCompositionEnd() {
      const armTrailing = !sawComposingEnter;
      composing = false;
      sawComposingEnter = false;
      pendingTrailingEndAt = armTrailing ? now() : null;
    },
    onCompositionCancel() {
      composing = false;
      sawComposingEnter = false;
      pendingTrailingEndAt = null;
      consumedEvent = null;
    },
    onInput(isComposing: boolean) {
      if (isComposing) {
        composing = true;
        sawComposingEnter = false;
      } else {
        composing = false;
      }
    },
    onKeyUp() {
      pendingTrailingEndAt = null;
    },
    onBlur() {
      composing = false;
      sawComposingEnter = false;
      pendingTrailingEndAt = null;
      consumedEvent = null;
    },
    isComposingKeyDown(event: ImeKeyboardLike): boolean {
      const native = (event.nativeEvent ?? event) as object;
      if (consumedEvent !== null && native === consumedEvent) {
        return true;
      }
      if (composing || isImeKeyEvent(event)) {
        const nativeIsComposing = (event.nativeEvent?.isComposing ?? event.isComposing) === true;
        if ((composing || nativeIsComposing) && event.key === 'Enter') {
          sawComposingEnter = true;
        }
        pendingTrailingEndAt = null;
        consumedEvent = native;
        return true;
      }
      if (pendingTrailingEndAt !== null) {
        const elapsed = now() - pendingTrailingEndAt;
        pendingTrailingEndAt = null;
        if (elapsed >= 0 && elapsed <= POST_COMPOSITION_END_MS && event.key === 'Enter') {
          consumedEvent = native;
          return true;
        }
      }
      return false;
    },
  };
}

const guards = new WeakMap<EventTarget, CompositionGuard>();
const activeGuards = new Set<CompositionGuard>();
let trackedDocument: Document | null = null;
let trackedWindow: Window | null = null;

function normalizeTarget(target: EventTarget | null | undefined): EventTarget | null {
  if (target == null || typeof target !== 'object') return null;
  if (
    typeof Node === 'function' &&
    typeof Element === 'function' &&
    target instanceof Node &&
    !(target instanceof Element)
  ) {
    return target.parentElement;
  }
  return target;
}

function getOrCreateGuard(target: EventTarget): CompositionGuard {
  let guard = guards.get(target);
  if (guard === undefined) {
    guard = createCompositionGuard();
    guards.set(target, guard);
  }
  return guard;
}

function clearActiveGuards(): void {
  for (const guard of activeGuards) {
    guard.onBlur();
  }
  activeGuards.clear();
}

function ensureDocumentImeTracker(): void {
  const doc = typeof document !== 'undefined' ? document : null;
  if (doc !== null && doc !== trackedDocument) {
    if (trackedDocument !== null) {
      clearActiveGuards();
    }
    if (typeof doc.addEventListener === 'function') {
      trackedDocument = doc;

      doc.addEventListener(
        'compositionstart',
        (event) => {
          const target = normalizeTarget(event.target);
          if (target === null) return;
          const guard = getOrCreateGuard(target);
          guard.onCompositionStart();
          activeGuards.add(guard);
        },
        true,
      );
      doc.addEventListener(
        'compositionupdate',
        (event) => {
          const target = normalizeTarget(event.target);
          if (target === null) return;
          const guard = getOrCreateGuard(target);
          guard.onCompositionUpdate();
          activeGuards.add(guard);
        },
        true,
      );
      doc.addEventListener(
        'compositionend',
        (event) => {
          const target = normalizeTarget(event.target);
          if (target === null) return;
          const guard = getOrCreateGuard(target);
          guard.onCompositionEnd();
          activeGuards.delete(guard);
        },
        true,
      );
      doc.addEventListener(
        'compositioncancel',
        (event) => {
          const target = normalizeTarget(event.target);
          if (target === null) return;
          const guard = guards.get(target);
          if (guard === undefined) return;
          guard.onCompositionCancel();
          activeGuards.delete(guard);
        },
        true,
      );
      doc.addEventListener(
        'input',
        (event) => {
          const target = normalizeTarget(event.target);
          if (target === null) return;
          const guard = guards.get(target);
          if (guard === undefined) return;
          const isComposing =
            event != null &&
            typeof event === 'object' &&
            'isComposing' in event &&
            (event as { isComposing?: boolean }).isComposing === true;
          guard.onInput(isComposing);
          if (!isComposing) {
            activeGuards.delete(guard);
          }
        },
        true,
      );
      doc.addEventListener(
        'keyup',
        (event) => {
          const target = normalizeTarget(event.target);
          if (target === null) return;
          guards.get(target)?.onKeyUp();
        },
        true,
      );
      doc.addEventListener(
        'blur',
        (event) => {
          const target = normalizeTarget(event.target);
          if (target === null) return;
          const guard = guards.get(target);
          if (guard === undefined) return;
          guard.onBlur();
          activeGuards.delete(guard);
        },
        true,
      );
      doc.addEventListener('visibilitychange', () => {
        if (doc.visibilityState !== 'hidden') return;
        clearActiveGuards();
      });
    } else {
      trackedDocument = null;
    }
  }

  const win = typeof window !== 'undefined' ? window : null;
  if (win !== null && win !== trackedWindow && typeof win.addEventListener === 'function') {
    trackedWindow = win;
    win.addEventListener('blur', clearActiveGuards);
  }
}

ensureDocumentImeTracker();

export function isImeComposing(
  event: ImeKeyboardLike,
  fallbackTarget?: EventTarget | null,
): boolean {
  ensureDocumentImeTracker();
  const native = event.nativeEvent ?? event;
  const target = normalizeTarget(
    native.target ?? event.target ?? event.currentTarget ?? fallbackTarget,
  );
  if (target !== null) {
    const guard = guards.get(target);
    if (guard !== undefined) {
      return guard.isComposingKeyDown(event);
    }
    if (isImeKeyEvent(event)) {
      return getOrCreateGuard(target).isComposingKeyDown(event);
    }
    return false;
  }
  return isImeKeyEvent(event);
}
