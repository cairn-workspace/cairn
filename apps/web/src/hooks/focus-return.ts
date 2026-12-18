import { useLayoutEffect, useRef } from 'react';

interface Focusable {
  isConnected: boolean;
  focus(options?: FocusOptions): void;
}

type Target = () => Focusable | null;

function pointerDriven(): boolean {
  return document.documentElement.dataset.pointerFocus !== undefined;
}

function focusDropped(): boolean {
  const focused = document.activeElement;
  return focused === null || focused === document.body;
}

function focusIfDropped(...candidates: readonly (Focusable | null)[]): void {
  if (!focusDropped()) return;
  const target = candidates.find((el) => el?.isConnected === true);
  target?.focus({ preventScroll: true });
}

export function useFocusReturn(
  active: boolean,
  target?: Target,
  options: { keyboardOnly?: boolean } = {},
): void {
  const opener = useRef<HTMLElement | null>(null);
  const wasActive = useRef(false);
  const targetRef = useRef(target);
  targetRef.current = target;
  if (active && !wasActive.current) {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }
  useLayoutEffect(() => {
    const ended = wasActive.current && !active;
    wasActive.current = active;
    if (ended && !(options.keyboardOnly === true && pointerDriven())) {
      const opened = opener.current;
      requestAnimationFrame(() => focusIfDropped(targetRef.current?.() ?? null, opened));
    }
  }, [active]);
}

export function returnFocusAfterUnmount(target: Target): void {
  requestAnimationFrame(() => focusIfDropped(target()));
}
